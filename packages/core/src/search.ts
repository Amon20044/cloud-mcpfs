import { globToRegExp, normalizePath } from "./path.ts";
import { PosixError, type ActorContext, type Dirent } from "./posix.ts";
import type { SqlAdapter } from "./storage.ts";
import { clampLimit } from "./tool-args.ts";

/**
 * Resource-Aware 4-Layer Parallel Search Engine (Linux VFS + Cloudflare D1 FTS5 + R2 CAS).
 *
 * Mirrors how a human engineer searches a Linux filesystem, accelerated with edge indexing
 * and guarded by explicit time, byte, and storage-request budgets:
 *   Layer 0 (L0:cwd)      — Current working directory / active path focus (DO SQLite)
 *   Layer 1 (L1:tree)     — Parallel POSIX path / filename / metadata walk (DO SQLite)
 *   Layer 2 (L2:d1-fts5)  — Full-text BM25 search via pluggable D1 FTS5 index (runs in parallel!)
 *   Layer 3 (L3:r2-deep)  — Bounded-concurrency, budget-guarded deep scan of R2 CAS / unindexed files
 */

export type SearchLayer = "L0:cwd" | "L1:tree" | "L2:d1-fts5" | "L3:r2-deep";
export type SearchMode = "quick" | "balanced" | "deep" | "adaptive";

export interface IndexedDocument {
  workspace: string;
  branch: string;
  path: string;
  title: string;
  content: string;
  contentHash: string;
  size: number;
  mtimeMs: number;
}

export interface IndexHit {
  path: string;
  title: string;
  score: number;
  snippet: string;
  contentHash: string;
  mtimeMs: number;
}

/** Pluggable search index contract (Cloudflare D1 FTS5, local SQLite FTS5, or custom vector/BM25). */
export interface SearchIndexAdapter {
  readonly name: string;
  upsert(doc: IndexedDocument): Promise<void>;
  remove(workspace: string, branch: string, path: string): Promise<void>;
  /**
   * Optional. Remove `path` and every document under it (a deleted or renamed directory).
   * Without it, the engine removes `path` alone; searches still hide paths that no longer exist.
   */
  removeTree?(workspace: string, branch: string, path: string): Promise<void>;
  /** Optional. Remove every document of a branch (a deleted branch). */
  removeBranch?(workspace: string, branch: string): Promise<void>;
  /**
   * Optional. Replace `toBranch`'s documents with a copy of `fromBranch`'s (a fork).
   * Without it, the engine indexes the new branch's files one by one.
   */
  copyBranch?(workspace: string, fromBranch: string, toBranch: string): Promise<void>;
  search(opts: {
    workspace: string;
    branch: string;
    query: string;
    pathPrefix?: string;
    limit?: number;
  }): Promise<IndexHit[]>;
}

export interface LayeredSearchHit {
  path: string;
  score: number;
  layer: SearchLayer;
  version?: number;
  line?: number;
  snippet: string;
  size: number;
  mtimeMs: number;
}

export interface SearchUsage {
  durationMs: number;
  filesScanned: number;
  bytesScanned: number;
  storageRequests: number;
}

export interface LayeredSearchResult {
  query: string;
  cwd: string;
  branch: string;
  mode: SearchMode;
  indexBackend: string;
  layersRun: SearchLayer[];
  complete: boolean;
  truncated: boolean;
  budgetExceeded: "deadline" | "bytes" | "requests" | null;
  usage: SearchUsage;
  timingsMs: {
    l0Cwd: number;
    l1Tree: number;
    l2Index: number;
    l3DeepR2: number;
    total: number;
  };
  hits: LayeredSearchHit[];
}

export interface LayeredSearchOptions {
  branch?: string;
  cwd?: string;
  pathPrefix?: string;
  glob?: string;
  /** Structured file extension filters (e.g. [".ts", ".md"] or ["ts", "md"]). */
  extensions?: string[];
  /** Glob patterns to exclude (e.g. ["**\/node_modules\/**", "**\/*.min.js"]). */
  exclude?: string[];
  minSize?: number;
  maxSize?: number;
  /** Execution mode: quick (L0+L1), balanced (L0+L1+L2), deep (L0+L1+L2+L3), adaptive (default). */
  mode?: SearchMode;
  /** Optional explicit layer allowlist override. */
  layers?: SearchLayer[];
  limit?: number;
  deepScan?: boolean;
  concurrency?: number;
  /** Soft wall-clock deadline (ms) for bounded L3 scanning. */
  deadlineMs?: number;
  /** Maximum cumulative bytes to read during L3 deep scan. */
  maxScanBytes?: number;
  /** Maximum number of file reads during L3 deep scan. */
  maxStorageRequests?: number;
  actor?: ActorContext;
}

/* ==================== 1. Cloudflare D1 FTS5 Search Index Adapter ==================== */

export interface D1DatabaseLike {
  prepare(sql: string): {
    bind(...args: unknown[]): {
      all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
      first<T = Record<string, unknown>>(): Promise<T | null>;
      run(): Promise<unknown>;
    };
  };
}

export const MCPFS_D1_INDEX_SQL = `
CREATE TABLE IF NOT EXISTS mcpfs_files (
  rowid_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace    TEXT NOT NULL,
  branch       TEXT NOT NULL,
  path         TEXT NOT NULL,
  title        TEXT NOT NULL,
  content      TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  size         INTEGER NOT NULL,
  mtime_ms     INTEGER NOT NULL,
  UNIQUE(workspace, branch, path)
);

-- UNIQUE(workspace, branch, path) already indexes these columns; an older build added a copy.
DROP INDEX IF EXISTS idx_mcpfs_files_scope;

CREATE VIRTUAL TABLE IF NOT EXISTS mcpfs_files_fts USING fts5(
  path,
  title,
  content,
  content='mcpfs_files',
  content_rowid='rowid_id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS mcpfs_files_ai AFTER INSERT ON mcpfs_files BEGIN
  INSERT INTO mcpfs_files_fts(rowid, path, title, content)
  VALUES (new.rowid_id, new.path, new.title, new.content);
END;

CREATE TRIGGER IF NOT EXISTS mcpfs_files_ad AFTER DELETE ON mcpfs_files BEGIN
  INSERT INTO mcpfs_files_fts(mcpfs_files_fts, rowid, path, title, content)
  VALUES ('delete', old.rowid_id, old.path, old.title, old.content);
END;

CREATE TRIGGER IF NOT EXISTS mcpfs_files_au AFTER UPDATE ON mcpfs_files BEGIN
  INSERT INTO mcpfs_files_fts(mcpfs_files_fts, rowid, path, title, content)
  VALUES ('delete', old.rowid_id, old.path, old.title, old.content);
  INSERT INTO mcpfs_files_fts(rowid, path, title, content)
  VALUES (new.rowid_id, new.path, new.title, new.content);
END;
`;

function buildFtsMatch(query: string): string | null {
  const raw = query
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .match(/[a-z0-9_]+/g) ?? [];
  const terms = [...new Set(raw.filter((t) => t.length >= 2))].slice(0, 12);
  if (terms.length === 0) return null;
  // Words match by prefix ("bandw" finds "bandwidth"). A number matches only itself: as a
  // prefix, "93" would find "931z" in every ISO timestamp ending in .931Z.
  return terms.map((t) => (isNumberTerm(t) ? t : `${t}*`)).join(" OR ");
}

/** A query term made only of digits, which must match a whole number. */
export function isNumberTerm(term: string): boolean {
  return /^[0-9]+$/.test(term);
}

const ALNUM = /[a-z0-9]/i;

/**
 * Index of the next match of `term` in `lower` at or after `from`, or -1. Numbers and terms of
 * three characters or fewer match only as a whole token, with no letter or digit on either side,
 * so "93" finds "93%" but not "931" or "1930", and "id" does not match inside "void".
 */
export function findTerm(lower: string, term: string, from = 0): number {
  const whole = isNumberTerm(term) || term.length <= 3;
  for (let pos = lower.indexOf(term, from); pos >= 0; pos = lower.indexOf(term, pos + 1)) {
    if (!whole) return pos;
    const prev = pos > 0 ? lower[pos - 1]! : " ";
    const next = pos + term.length < lower.length ? lower[pos + term.length]! : " ";
    if (!ALNUM.test(prev) && !ALNUM.test(next)) return pos;
  }
  return -1;
}

export function extractSearchTerms(query: string): string[] {
  const raw = query
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .match(/[a-z0-9_.-]+/g) ?? [];
  return [...new Set(raw.filter((t) => t.length >= 2))].slice(0, 12);
}

export function makeExcerpt(text: string, terms: string[], maxLen = 220): { snippet: string; line?: number } {
  const lower = text.toLowerCase();
  let bestIdx = -1;
  for (const t of terms) {
    // A whole-token match first; a short word the index matched by prefix ("id" in "identity")
    // still gets an excerpt at that prefix. Numbers never fall back to a part of a longer number.
    let i = findTerm(lower, t);
    if (i < 0 && !isNumberTerm(t)) i = lower.indexOf(t);
    if (i >= 0 && (bestIdx === -1 || i < bestIdx)) bestIdx = i;
  }
  if (bestIdx === -1) {
    return { snippet: text.slice(0, maxLen).replace(/\s+/g, " ").trim() };
  }
  const line = text.slice(0, bestIdx).split("\n").length;
  const start = Math.max(0, bestIdx - 60);
  const raw = text.slice(start, start + maxLen).replace(/\s+/g, " ").trim();
  const snippet = (start > 0 ? "..." : "") + raw + (start + maxLen < text.length ? "..." : "");
  return { snippet, line };
}

/** `path` and everything under it, for a `substr(path, 1, n) = prefix` match that needs no LIKE escaping. */
function treePrefix(path: string): string {
  const norm = normalizePath(path);
  return norm === "/" ? "/" : `${norm}/`;
}

const REMOVE_TREE_SQL =
  "DELETE FROM mcpfs_files WHERE workspace = ? AND branch = ? AND (path = ? OR substr(path, 1, ?) = ?)";
const REMOVE_BRANCH_SQL = "DELETE FROM mcpfs_files WHERE workspace = ? AND branch = ?";
const COPY_BRANCH_SQL = `INSERT INTO mcpfs_files (workspace, branch, path, title, content, content_hash, size, mtime_ms)
  SELECT workspace, ?, path, title, content, content_hash, size, mtime_ms
  FROM mcpfs_files WHERE workspace = ? AND branch = ?`;

export class D1SearchIndexAdapter implements SearchIndexAdapter {
  readonly name = "cloudflare-d1-fts5";
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  async upsert(doc: IndexedDocument): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO mcpfs_files (workspace, branch, path, title, content, content_hash, size, mtime_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace, branch, path) DO UPDATE SET
           title = excluded.title,
           content = excluded.content,
           content_hash = excluded.content_hash,
           size = excluded.size,
           mtime_ms = excluded.mtime_ms`,
      )
      .bind(doc.workspace, doc.branch, doc.path, doc.title, doc.content, doc.contentHash, doc.size, doc.mtimeMs)
      .run();
  }

  async remove(workspace: string, branch: string, path: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM mcpfs_files WHERE workspace = ? AND branch = ? AND path = ?")
      .bind(workspace, branch, path)
      .run();
  }

  async removeTree(workspace: string, branch: string, path: string): Promise<void> {
    const prefix = treePrefix(path);
    await this.db.prepare(REMOVE_TREE_SQL).bind(workspace, branch, normalizePath(path), prefix.length, prefix).run();
  }

  async removeBranch(workspace: string, branch: string): Promise<void> {
    await this.db.prepare(REMOVE_BRANCH_SQL).bind(workspace, branch).run();
  }

  async copyBranch(workspace: string, fromBranch: string, toBranch: string): Promise<void> {
    await this.removeBranch(workspace, toBranch);
    await this.db.prepare(COPY_BRANCH_SQL).bind(toBranch, workspace, fromBranch).run();
  }

  async search(opts: {
    workspace: string;
    branch: string;
    query: string;
    pathPrefix?: string;
    limit?: number;
  }): Promise<IndexHit[]> {
    const ftsQ = buildFtsMatch(opts.query);
    if (!ftsQ) return [];
    const limit = clampLimit(opts.limit, 20, 100);
    const prefix = opts.pathPrefix && opts.pathPrefix !== "/" ? `${normalizePath(opts.pathPrefix)}%` : "%";
    const terms = extractSearchTerms(opts.query);

    const res = await this.db
      .prepare(
        `SELECT f.path, f.title, f.content, f.content_hash, f.mtime_ms,
                bm25(mcpfs_files_fts, 3.0, 2.0, 1.0) AS rank
         FROM mcpfs_files_fts
         JOIN mcpfs_files f ON f.rowid_id = mcpfs_files_fts.rowid
         WHERE mcpfs_files_fts MATCH ?
           AND f.workspace = ?
           AND f.branch = ?
           AND f.path LIKE ?
         ORDER BY rank ASC
         LIMIT ?`,
      )
      .bind(ftsQ, opts.workspace, opts.branch, prefix, limit)
      .all<{ path: string; title: string; content: string; content_hash: string; mtime_ms: number; rank: number }>();

    return (res.results ?? []).map((r) => ({
      path: r.path,
      title: r.title,
      score: Math.max(1, Math.min(30, -r.rank * 2.5)),
      snippet: makeExcerpt(r.content, terms).snippet,
      contentHash: r.content_hash,
      mtimeMs: r.mtime_ms,
    }));
  }
}

/* ==================== 2. Local SQLite FTS5 Adapter (Node.js / CI / Self-Hosted) ==================== */

export class LocalSqliteFtsAdapter implements SearchIndexAdapter {
  readonly name = "sqlite-fts5";
  private readonly sql: SqlAdapter;

  constructor(sql: SqlAdapter) {
    this.sql = sql;
    this.sql.exec(MCPFS_D1_INDEX_SQL);
  }

  async upsert(doc: IndexedDocument): Promise<void> {
    this.sql.run(
      `INSERT INTO mcpfs_files (workspace, branch, path, title, content, content_hash, size, mtime_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace, branch, path) DO UPDATE SET
         title = excluded.title,
         content = excluded.content,
         content_hash = excluded.content_hash,
         size = excluded.size,
         mtime_ms = excluded.mtime_ms`,
      doc.workspace,
      doc.branch,
      doc.path,
      doc.title,
      doc.content,
      doc.contentHash,
      doc.size,
      doc.mtimeMs,
    );
  }

  async remove(workspace: string, branch: string, path: string): Promise<void> {
    this.sql.run(
      "DELETE FROM mcpfs_files WHERE workspace = ? AND branch = ? AND path = ?",
      workspace,
      branch,
      path,
    );
  }

  async removeTree(workspace: string, branch: string, path: string): Promise<void> {
    const prefix = treePrefix(path);
    this.sql.run(REMOVE_TREE_SQL, workspace, branch, normalizePath(path), prefix.length, prefix);
  }

  async removeBranch(workspace: string, branch: string): Promise<void> {
    this.sql.run(REMOVE_BRANCH_SQL, workspace, branch);
  }

  async copyBranch(workspace: string, fromBranch: string, toBranch: string): Promise<void> {
    this.sql.transaction(() => {
      this.sql.run(REMOVE_BRANCH_SQL, workspace, toBranch);
      this.sql.run(COPY_BRANCH_SQL, toBranch, workspace, fromBranch);
    });
  }

  async search(opts: {
    workspace: string;
    branch: string;
    query: string;
    pathPrefix?: string;
    limit?: number;
  }): Promise<IndexHit[]> {
    const ftsQ = buildFtsMatch(opts.query);
    if (!ftsQ) return [];
    const limit = clampLimit(opts.limit, 20, 100);
    const prefix = opts.pathPrefix && opts.pathPrefix !== "/" ? `${normalizePath(opts.pathPrefix)}%` : "%";
    const terms = extractSearchTerms(opts.query);

    const rows = this.sql.all<{
      path: string;
      title: string;
      content: string;
      content_hash: string;
      mtime_ms: number;
      rank: number;
    }>(
      `SELECT f.path, f.title, f.content, f.content_hash, f.mtime_ms,
              bm25(mcpfs_files_fts, 3.0, 2.0, 1.0) AS rank
       FROM mcpfs_files_fts
       JOIN mcpfs_files f ON f.rowid_id = mcpfs_files_fts.rowid
       WHERE mcpfs_files_fts MATCH ?
         AND f.workspace = ?
         AND f.branch = ?
         AND f.path LIKE ?
       ORDER BY rank ASC
       LIMIT ?`,
      ftsQ,
      opts.workspace,
      opts.branch,
      prefix,
      limit,
    );

    return rows.map((r) => ({
      path: r.path,
      title: r.title,
      score: Math.max(1, Math.min(30, -r.rank * 2.5)),
      snippet: makeExcerpt(r.content, terms).snippet,
      contentHash: r.content_hash,
      mtimeMs: r.mtime_ms,
    }));
  }
}

/* ==================== 3. Parallel Bounded-Concurrency Helper ==================== */

export async function parallelMap<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<R>(items.length);
  let cursor = 0;

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await fn(items[idx]!, idx);
      }
    }),
  );
  return results;
}

/* ==================== 4. Resource-Aware 4-Layer Parallel Search Coordinator ==================== */

export interface SearchableFs {
  readonly workspaceId: string;
  find(rootPath?: string, opts?: { branch?: string; pattern?: string; type?: "file" | "dir" | "symlink"; actor?: ActorContext }): Dirent[];
  readFile(path: string, opts?: { branch?: string; actor?: ActorContext }): Promise<Uint8Array>;
}

const DEC = new TextDecoder("utf-8", { fatal: false });

function normalizeExtensions(exts?: string[]): string[] | null {
  if (!exts || exts.length === 0) return null;
  return exts.map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`));
}

/**
 * Where the tree walk starts. An actor jailed to `allowedPrefixes` may search a prefix that
 * contains its jail (the default `/` included): the walk then covers only the parts of the
 * jail inside that prefix, instead of failing on a directory the actor may not list.
 */
export function searchRoots(rootPrefix: string, actor?: ActorContext): { path: string; fromJail: boolean }[] {
  const root = normalizePath(rootPrefix);
  const jail = (actor?.allowedPrefixes ?? []).map((p) => normalizePath(p));
  if (jail.length === 0 || jail.includes("/")) return [{ path: root, fromJail: false }];
  const within = (path: string, prefix: string) => prefix === "/" || path === prefix || path.startsWith(`${prefix}/`);
  // The search prefix sits inside the jail: walk it as asked.
  if (jail.some((p) => within(root, p))) return [{ path: root, fromJail: false }];
  const inside = [...new Set(jail.filter((p) => within(p, root)))].sort();
  // Nothing of the jail is under the prefix: walk it anyway, so the caller gets EACCES.
  if (inside.length === 0) return [{ path: root, fromJail: false }];
  const roots: string[] = [];
  for (const p of inside) if (!roots.some((r) => within(p, r))) roots.push(p);
  return roots.map((path) => ({ path, fromJail: true }));
}

export async function executeLayeredSearch(
  fs: SearchableFs,
  query: string,
  opts: LayeredSearchOptions & { searchIndex?: SearchIndexAdapter | null; defaultBranch: string; defaultConcurrency: number },
): Promise<LayeredSearchResult> {
  const tTotal = performance.now();
  const branch = opts.branch ?? opts.defaultBranch;
  const cwd = normalizePath(opts.cwd ?? "/");
  const rootPrefix = normalizePath(opts.pathPrefix ?? "/");
  const limit = clampLimit(opts.limit, 12, 100);
  const concurrency = Math.max(1, opts.concurrency ?? opts.defaultConcurrency);
  const mode: SearchMode = opts.mode ?? (opts.deepScan ? "deep" : "adaptive");
  const explicitLayers = opts.layers ? new Set(opts.layers) : null;

  const allowLayer = (layer: SearchLayer): boolean => {
    if (explicitLayers) return explicitLayers.has(layer);
    if (mode === "quick") return layer === "L0:cwd" || layer === "L1:tree";
    if (mode === "balanced") return layer !== "L3:r2-deep";
    return true; // deep or adaptive
  };

  const terms = extractSearchTerms(query);
  const globRe = opts.glob ? globToRegExp(opts.glob) : null;
  const exts = normalizeExtensions(opts.extensions);
  const excludeRes = (opts.exclude ?? []).map((p) => globToRegExp(p));
  const minSize = opts.minSize;
  const maxSize = opts.maxSize;
  const deadlineMs = opts.deadlineMs;
  const maxScanBytes = opts.maxScanBytes ?? 16 * 1024 * 1024;
  const maxStorageRequests = opts.maxStorageRequests ?? 200;

  const matchesFilters = (f: Dirent): boolean => {
    if (rootPrefix !== "/" && f.path !== rootPrefix && !f.path.startsWith(`${rootPrefix}/`)) return false;
    if (exts && !exts.some((ext) => f.path.toLowerCase().endsWith(ext))) return false;
    if (excludeRes.some((re) => re.test(f.path))) return false;
    if (minSize !== undefined && f.size < minSize) return false;
    if (maxSize !== undefined && f.size > maxSize) return false;
    return true;
  };

  const layersRun: SearchLayer[] = [];
  const timingsMs = { l0Cwd: 0, l1Tree: 0, l2Index: 0, l3DeepR2: 0, total: 0 };
  const usage: SearchUsage = { durationMs: 0, filesScanned: 0, bytesScanned: 0, storageRequests: 0 };
  let budgetExceeded: "deadline" | "bytes" | "requests" | null = null;
  let complete = true;
  const hitMap = new Map<string, LayeredSearchHit>();

  const recordHit = (hit: LayeredSearchHit) => {
    const prev = hitMap.get(hit.path);
    if (!prev || hit.score > prev.score) hitMap.set(hit.path, hit);
  };

  // Run L0 (cwd focus), L1 (tree/path metadata), and L2 (D1/SQLite FTS5) IN PARALLEL!
  const l0Task = (async () => {
    if (cwd === "/" || !allowLayer("L0:cwd")) return [] as Dirent[];
    const t0 = performance.now();
    layersRun.push("L0:cwd");
    try {
      const localFiles = fs.find(cwd, { branch, type: "file", pattern: opts.glob, actor: opts.actor }).filter(matchesFilters);
      timingsMs.l0Cwd = Number((performance.now() - t0).toFixed(2));
      return localFiles;
    } catch {
      timingsMs.l0Cwd = Number((performance.now() - t0).toFixed(2));
      return [] as Dirent[];
    }
  })();

  const l1Task = (async () => {
    const t0 = performance.now();
    if (allowLayer("L1:tree")) layersRun.push("L1:tree");
    const rawFiles: Dirent[] = [];
    for (const root of searchRoots(rootPrefix, opts.actor)) {
      try {
        rawFiles.push(...fs.find(root.path, { branch, type: "file", pattern: opts.glob, actor: opts.actor }));
      } catch (e) {
        // A prefix the actor may read but nobody has created yet holds nothing to find.
        if (!(root.fromJail && e instanceof PosixError && (e.code === "ENOENT" || e.code === "ENOTDIR"))) throw e;
      }
    }
    const allFiles = rawFiles.filter(matchesFilters);
    if (allowLayer("L1:tree")) {
      for (const f of allFiles) {
        const lowerPath = f.path.toLowerCase();
        let pathScore = 0;
        for (const term of terms) {
          // Numbers match whole numbers in paths too; words keep matching anywhere in the path.
          const inPath = isNumberTerm(term) ? findTerm(lowerPath, term) >= 0 : lowerPath.includes(term);
          if (!inPath) continue;
          const inName = isNumberTerm(term) ? findTerm(f.name.toLowerCase(), term) >= 0 : f.name.toLowerCase().includes(term);
          pathScore += inName ? 5.0 : 2.5;
        }
        if (pathScore > 0) {
          const inCwd = cwd !== "/" && (f.path === cwd || f.path.startsWith(`${cwd}/`));
          recordHit({
            path: f.path,
            score: pathScore + (inCwd ? 3.0 : 0),
            layer: inCwd ? "L0:cwd" : "L1:tree",
            version: f.version,
            snippet: `Path match: ${f.path} (${f.size} B)`,
            size: f.size,
            mtimeMs: f.mtimeMs,
          });
        }
      }
    }
    timingsMs.l1Tree = Number((performance.now() - t0).toFixed(2));
    return allFiles;
  })();

  const l2Task = (async () => {
    if (!opts.searchIndex || !allowLayer("L2:d1-fts5")) return [] as IndexHit[];
    const t0 = performance.now();
    layersRun.push("L2:d1-fts5");
    try {
      const idxHits = await opts.searchIndex.search({
        workspace: fs.workspaceId,
        branch,
        query,
        pathPrefix: rootPrefix !== "/" ? rootPrefix : undefined,
        limit: limit * 2,
      });
      timingsMs.l2Index = Number((performance.now() - t0).toFixed(2));
      return idxHits;
    } catch {
      timingsMs.l2Index = Number((performance.now() - t0).toFixed(2));
      return [] as IndexHit[];
    }
  })();

  const [cwdFiles, allFiles, idxHits] = await Promise.all([l0Task, l1Task, l2Task]);
  const byPath = new Map(allFiles.map((f) => [f.path, f]));

  for (const h of idxHits) {
    if (globRe && !globRe.test(h.path)) continue;
    // Authoritative VFS guard: never expose deleted, unauthorized, or filtered-out files from a stale index
    const meta = byPath.get(h.path);
    if (!meta) continue;
    const inCwd = cwd !== "/" && (h.path === cwd || h.path.startsWith(`${cwd}/`));
    recordHit({
      path: h.path,
      score: h.score + (inCwd ? 4.0 : 0),
      layer: "L2:d1-fts5",
      version: meta.version,
      snippet: h.snippet,
      size: meta.size,
      mtimeMs: meta.mtimeMs,
    });
  }

  // Layer 3: Resource-bounded parallel content deep-scan (inline SQLite + R2 CAS)
  const shouldRunDeep =
    allowLayer("L3:r2-deep") &&
    terms.length > 0 &&
    (mode === "deep" || Boolean(opts.deepScan) || !opts.searchIndex || hitMap.size < Math.min(limit, 5));

  if (shouldRunDeep) {
    const t0 = performance.now();
    layersRun.push("L3:r2-deep");
    const ordered: Dirent[] = [];
    const seen = new Set<string>();
    for (const f of [...cwdFiles, ...allFiles]) {
      if (seen.has(f.path)) continue;
      seen.add(f.path);
      if (mode !== "deep" && !opts.deepScan && hitMap.get(f.path)?.layer === "L2:d1-fts5") continue;
      ordered.push(f);
    }

    let stopped = false;
    const candidates = ordered.slice(0, maxStorageRequests);
    if (ordered.length > maxStorageRequests) {
      budgetExceeded = "requests";
      complete = false;
    }

    await parallelMap(candidates, concurrency, async (f) => {
      if (stopped) return;
      if (deadlineMs !== undefined && performance.now() - tTotal >= deadlineMs) {
        stopped = true;
        budgetExceeded = "deadline";
        complete = false;
        return;
      }
      if (usage.bytesScanned >= maxScanBytes) {
        stopped = true;
        budgetExceeded = "bytes";
        complete = false;
        return;
      }
      try {
        usage.storageRequests++;
        const bytes = await fs.readFile(f.path, { branch, actor: opts.actor });
        usage.filesScanned++;
        usage.bytesScanned += bytes.byteLength;
        if (usage.bytesScanned > maxScanBytes) {
          stopped = true;
          budgetExceeded = "bytes";
          complete = false;
        }
        const probe = bytes.subarray(0, Math.min(bytes.byteLength, 4096));
        if (probe.includes(0)) return; // binary file
        const text = DEC.decode(bytes);
        const lower = text.toLowerCase();
        let score = 0;
        for (const t of terms) {
          let count = 0;
          for (let pos = findTerm(lower, t); pos >= 0 && count < 6; pos = findTerm(lower, t, pos + t.length)) count++;
          if (count > 0) score += 2.0 + Math.min(count, 5) * 0.6;
        }
        if (score > 0) {
          const inCwd = cwd !== "/" && (f.path === cwd || f.path.startsWith(`${cwd}/`));
          const ex = makeExcerpt(text, terms);
          recordHit({
            path: f.path,
            score: score + (inCwd ? 3.5 : 0),
            layer: inCwd && f.size <= 16384 ? "L0:cwd" : "L3:r2-deep",
            version: f.version,
            line: ex.line,
            snippet: ex.snippet,
            size: f.size,
            mtimeMs: f.mtimeMs,
          });
        }
      } catch {
        /* ignore transient unreadable file */
      }
    });
    timingsMs.l3DeepR2 = Number((performance.now() - t0).toFixed(2));
  } else if (mode === "quick" || (mode === "balanced" && !opts.searchIndex)) {
    // Quick mode intentionally skips content scan; note that content wasn't exhaustively scanned
    complete = true;
  }

  const allHits = [...hitMap.values()].sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs);
  const truncated = allHits.length > limit || !complete;
  const hits = allHits.slice(0, limit);

  timingsMs.total = Number((performance.now() - tTotal).toFixed(2));
  usage.durationMs = timingsMs.total;

  return {
    query,
    cwd,
    branch,
    mode,
    indexBackend: opts.searchIndex?.name ?? "vfs-parallel-scan",
    layersRun,
    complete,
    truncated,
    budgetExceeded,
    usage,
    timingsMs,
    hits,
  };
}

import { globToRegExp, normalizePath } from "./path.ts";
import type { ActorContext, Dirent } from "./posix.ts";
import type { SqlAdapter } from "./storage.ts";

/**
 * Layer-by-Layer Parallel Search Engine (Linux VFS + Cloudflare D1 FTS5 + R2 CAS).
 *
 * Mirrors how a human engineer searches a Linux filesystem, accelerated with edge indexing:
 *   Layer 0 (L0:cwd)      — Current working directory / active path focus (DO SQLite)
 *   Layer 1 (L1:tree)     — Parallel POSIX path / filename / metadata walk (DO SQLite)
 *   Layer 2 (L2:d1-fts5)  — Full-text BM25 search via pluggable D1 FTS5 index (runs in parallel!)
 *   Layer 3 (L3:r2-deep)  — Bounded-concurrency parallel content deep scan of R2 CAS / unindexed files
 */

export type SearchLayer = "L0:cwd" | "L1:tree" | "L2:d1-fts5" | "L3:r2-deep";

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
  line?: number;
  snippet: string;
  size: number;
  mtimeMs: number;
}

export interface LayeredSearchResult {
  query: string;
  cwd: string;
  branch: string;
  indexBackend: string;
  layersRun: SearchLayer[];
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
  glob?: string;
  limit?: number;
  deepScan?: boolean;
  concurrency?: number;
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

CREATE INDEX IF NOT EXISTS idx_mcpfs_files_scope
  ON mcpfs_files (workspace, branch, path);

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
  const terms = extractSearchTerms(query)
    .map((t) => t.replace(/[^a-z0-9_]/g, ""))
    .filter((t) => t.length >= 2);
  if (terms.length === 0) return null;
  return terms.map((t) => `${t}*`).join(" OR ");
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
    const i = lower.indexOf(t);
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

  async search(opts: {
    workspace: string;
    branch: string;
    query: string;
    pathPrefix?: string;
    limit?: number;
  }): Promise<IndexHit[]> {
    const ftsQ = buildFtsMatch(opts.query);
    if (!ftsQ) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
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

  async search(opts: {
    workspace: string;
    branch: string;
    query: string;
    pathPrefix?: string;
    limit?: number;
  }): Promise<IndexHit[]> {
    const ftsQ = buildFtsMatch(opts.query);
    if (!ftsQ) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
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

/* ==================== 4. 4-Layer Parallel Search Coordinator ==================== */

export interface SearchableFs {
  readonly workspaceId: string;
  find(rootPath?: string, opts?: { branch?: string; pattern?: string; type?: "file" | "dir" | "symlink"; actor?: ActorContext }): Dirent[];
  readFile(path: string, opts?: { branch?: string; actor?: ActorContext }): Promise<Uint8Array>;
}

const DEC = new TextDecoder("utf-8", { fatal: false });

export async function executeLayeredSearch(
  fs: SearchableFs,
  query: string,
  opts: LayeredSearchOptions & { searchIndex?: SearchIndexAdapter | null; defaultBranch: string; defaultConcurrency: number },
): Promise<LayeredSearchResult> {
  const tTotal = performance.now();
  const branch = opts.branch ?? opts.defaultBranch;
  const cwd = normalizePath(opts.cwd ?? "/");
  const limit = Math.max(1, Math.min(opts.limit ?? 12, 100));
  const concurrency = Math.max(1, opts.concurrency ?? opts.defaultConcurrency);
  const terms = extractSearchTerms(query);
  const globRe = opts.glob ? globToRegExp(opts.glob) : null;
  const layersRun: SearchLayer[] = [];

  const timingsMs = { l0Cwd: 0, l1Tree: 0, l2Index: 0, l3DeepR2: 0, total: 0 };
  const hitMap = new Map<string, LayeredSearchHit>();

  const recordHit = (hit: LayeredSearchHit) => {
    const prev = hitMap.get(hit.path);
    if (!prev || hit.score > prev.score) hitMap.set(hit.path, hit);
  };

  // Run L0 (cwd focus), L1 (tree/path metadata), and L2 (D1/SQLite FTS5) IN PARALLEL!
  const l0Task = (async () => {
    if (cwd === "/") return [] as Dirent[];
    const t0 = performance.now();
    layersRun.push("L0:cwd");
    try {
      const localFiles = fs.find(cwd, { branch, type: "file", pattern: opts.glob, actor: opts.actor });
      timingsMs.l0Cwd = Number((performance.now() - t0).toFixed(2));
      return localFiles;
    } catch {
      timingsMs.l0Cwd = Number((performance.now() - t0).toFixed(2));
      return [] as Dirent[];
    }
  })();

  const l1Task = (async () => {
    const t0 = performance.now();
    layersRun.push("L1:tree");
    const allFiles = fs.find("/", { branch, type: "file", pattern: opts.glob, actor: opts.actor });
    for (const f of allFiles) {
      const lowerPath = f.path.toLowerCase();
      let pathScore = 0;
      for (const term of terms) {
        if (lowerPath.includes(term)) pathScore += f.name.toLowerCase().includes(term) ? 5.0 : 2.5;
      }
      if (pathScore > 0) {
        const inCwd = cwd !== "/" && (f.path === cwd || f.path.startsWith(`${cwd}/`));
        recordHit({
          path: f.path,
          score: pathScore + (inCwd ? 3.0 : 0),
          layer: inCwd ? "L0:cwd" : "L1:tree",
          snippet: `Path match: ${f.path} (${f.size} B)`,
          size: f.size,
          mtimeMs: f.mtimeMs,
        });
      }
    }
    timingsMs.l1Tree = Number((performance.now() - t0).toFixed(2));
    return allFiles;
  })();

  const l2Task = (async () => {
    if (!opts.searchIndex) return [] as IndexHit[];
    const t0 = performance.now();
    layersRun.push("L2:d1-fts5");
    try {
      const idxHits = await opts.searchIndex.search({
        workspace: fs.workspaceId,
        branch,
        query,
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
    const meta = byPath.get(h.path);
    if (!meta) continue; // Guard against stale index entry on deleted/other branch file
    const inCwd = cwd !== "/" && (h.path === cwd || h.path.startsWith(`${cwd}/`));
    recordHit({
      path: h.path,
      score: h.score + (inCwd ? 4.0 : 0),
      layer: "L2:d1-fts5",
      snippet: h.snippet,
      size: meta.size,
      mtimeMs: meta.mtimeMs,
    });
  }

  // Layer 3: Bounded parallel content deep-scan (inline SQLite + R2 CAS) when no FTS index OR deepScan requested OR hits sparse
  const needDeep = Boolean(opts.deepScan || !opts.searchIndex || hitMap.size < Math.min(limit, 5));
  if (needDeep && terms.length > 0) {
    const t0 = performance.now();
    layersRun.push("L3:r2-deep");
    // Prioritize L0 cwd files first, then remaining files, skipping already strong L2 FTS hits unless deepScan forced
    const ordered: Dirent[] = [];
    const seen = new Set<string>();
    for (const f of [...cwdFiles, ...allFiles]) {
      if (seen.has(f.path)) continue;
      seen.add(f.path);
      if (!opts.deepScan && hitMap.get(f.path)?.layer === "L2:d1-fts5") continue;
      ordered.push(f);
    }
    const candidates = ordered.slice(0, 200);

    await parallelMap(candidates, concurrency, async (f) => {
      try {
        const bytes = await fs.readFile(f.path, { branch, actor: opts.actor });
        const probe = bytes.subarray(0, Math.min(bytes.byteLength, 4096));
        if (probe.includes(0)) return; // binary file
        const text = DEC.decode(bytes);
        const lower = text.toLowerCase();
        let score = 0;
        for (const t of terms) {
          let pos = lower.indexOf(t);
          let count = 0;
          while (pos >= 0 && count < 6) {
            count++;
            pos = lower.indexOf(t, pos + t.length);
          }
          if (count > 0) score += 2.0 + Math.min(count, 5) * 0.6;
        }
        if (score > 0) {
          const inCwd = cwd !== "/" && (f.path === cwd || f.path.startsWith(`${cwd}/`));
          const ex = makeExcerpt(text, terms);
          recordHit({
            path: f.path,
            score: score + (inCwd ? 3.5 : 0),
            layer: inCwd && f.size <= 16384 ? "L0:cwd" : "L3:r2-deep",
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
  }

  const hits = [...hitMap.values()]
    .sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs)
    .slice(0, limit);

  timingsMs.total = Number((performance.now() - tTotal).toFixed(2));
  return {
    query,
    cwd,
    branch,
    indexBackend: opts.searchIndex?.name ?? "vfs-parallel-scan",
    layersRun,
    timingsMs,
    hits,
  };
}

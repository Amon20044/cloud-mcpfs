import { assertAccess, branchAllowed, DEFAULT_ACTOR, pathAllowed } from "./auth.ts";
import { chunkAndHash, sha256Hex } from "./cdc.ts";
import { resolveMcpfsConfig, type McpfsConfig, type PartialMcpfsConfig } from "./config.ts";
import { basename, dirname, globToRegExp, joinPath, normalizePath, resolveSymlinkTarget, splitPath } from "./path.ts";
import {
  DEFAULT_DIR_MODE,
  DEFAULT_FILE_MODE,
  DEFAULT_LINK_MODE,
  formatMode,
  isDir,
  isFile,
  isSymlink,
  PosixError,
  S_IFMT,
  fileTypeOf,
  type ActorContext,
  type AuditEvent,
  type BranchInfo,
  type DiffEntry,
  type Dirent,
  type GcReport,
  type GrepMatch,
  type LockInfo,
  type MergeConflict,
  type MergeResult,
  type SnapshotInfo,
  type Stat,
  type StatFs,
  type WatchEvent,
} from "./posix.ts";
import { countLines, countNewlines, joinLines, resolveInsertPoint, resolveLineRange, splitLines, type LineRangeMode } from "./lines.ts";
import { applyUnifiedDiff, type AppliedPatch } from "./patch.ts";
import { migrateSchema, type MigrationReport } from "./migrations.ts";
import {
  executeLayeredSearch,
  parallelMap,
  type LayeredSearchOptions,
  type LayeredSearchResult,
  type SearchIndexAdapter,
} from "./search.ts";
import { batches, encodeKeySegment, SQL_MAX_PARAMS, type BlobStore, type SqlAdapter } from "./storage.ts";
import { clampLimit } from "./tool-args.ts";

/* ---------- Internal row shapes ---------- */

interface BranchRow {
  id: number;
  name: string;
  parent_id: number | null;
  base_seq: number;
  head_seq: number;
  created_at: number;
  created_by: string;
}

interface BlobRow {
  hash: string;
  size: number;
  r2_key: string;
  created_at: number;
}

interface InodeMarkRow {
  ino: number;
  deleted: number;
  storage: string;
  content_hash: string | null;
}

interface InodeRow {
  branch_id: number;
  ino: number;
  seq: number;
  deleted: number;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  nlink: number;
  version: number;
  content_hash: string | null;
  storage: "none" | "inline" | "cas";
  inline_data: Uint8Array | null;
  symlink_tgt: string | null;
  chunk_count: number;
  atime_ms: number;
  mtime_ms: number;
  ctime_ms: number;
}

interface DentryRow {
  branch_id: number;
  parent_ino: number;
  name: string;
  seq: number;
  child_ino: number | null;
  deleted: number;
}

interface ManifestRow {
  content_hash: string;
  ord: number;
  chunk_hash: string;
  offset_bytes: number;
  length_bytes: number;
}

/** How many times an append-like update re-applies itself after losing a version race. */
const UPDATE_RETRY_ATTEMPTS = 8;

/**
 * An idempotency key a mutation is about to use. The write that carries it records the key in
 * its own commit transaction, so the key and the change land together or not at all.
 */
interface IdempotencyClaim {
  key: string;
  op: string;
  branch: string;
  path: string;
  requestHash: string;
  /** Builds the result stored under the key from the stat the write committed. */
  shape: (stat: Stat) => unknown;
  /** True once a commit recorded the key. */
  recorded: boolean;
}

/** Thrown inside a commit to roll it back when another writer already used the same key. */
class IdempotentReplay extends Error {
  constructor() {
    super("idempotency key already recorded");
    this.name = "IdempotentReplay";
  }
}

function assertXattrName(name: unknown, path: string, syscall: string): void {
  if (typeof name !== "string" || !name || name.length > 128) {
    throw new PosixError("EINVAL", "extended attribute name must be 1..128 characters", { path, syscall });
  }
}

/** Strings longer than this are fingerprinted by their hash, not written into the request JSON. */
const REQUEST_INLINE_MAX = 1024;

/**
 * A fingerprint of a mutation's arguments: the same call always gives the same hash, and a
 * string or its UTF-8 bytes count as the same content.
 */
async function requestHashOf(op: string, branch: string, path: string, args: readonly unknown[]): Promise<string> {
  const parts: unknown[] = [];
  for (const a of args) {
    if (a instanceof Uint8Array) parts.push({ bytes: await sha256Hex(a) });
    else if (typeof a === "string" && a.length > REQUEST_INLINE_MAX) parts.push({ bytes: await sha256Hex(UTF8_ENC.encode(a)) });
    else if (typeof a === "string") parts.push({ text: a });
    else parts.push(a ?? null);
  }
  return sha256Hex(UTF8_ENC.encode(JSON.stringify([op, branch, path, parts])));
}

/** Bytes a write already has in hand, so the search index need not read them back. */
interface IndexHint {
  contentHash: string;
  data: Uint8Array;
  /** The inode as the write committed it, and the commit's seq: valid while the branch head is still there. */
  inode?: InodeRow;
  seq?: number;
}

interface BranchSlice {
  branchId: number;
  maxSeq: number;
}

export interface VfsOptions {
  workspaceId: string;
  tenantId?: string;
  sql: SqlAdapter;
  blobs: BlobStore;
  /** Optional D1 FTS5 / SQLite FTS5 / custom search index for L2 parallel search. */
  searchIndex?: SearchIndexAdapter | null;
  /** Complete zero-hardcoding runtime configuration (every default is overridable). */
  config?: PartialMcpfsConfig;
  inlineThresholdBytes?: number;
  hotCacheMaxBytes?: number;
  onWatch?: (event: WatchEvent) => void;
  now?: () => number;
}

export interface CatResult {
  path: string;
  branch: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  hasMore: boolean;
  content: string;
}

export interface WcResult {
  path: string;
  /** Lines as `cat` counts them: a final line without a newline still counts. */
  lines: number;
  /** Newline characters, which is what POSIX `wc -l` prints. */
  newlines: number;
  words: number;
  bytes: number;
  chars: number;
}

export interface OccurrenceMatch {
  path: string;
  line: number;
  column: number;
  match: string;
  text: string;
  before: string[];
  after: string[];
}

export interface OccurrenceSearchResult {
  pattern: string;
  totalMatches: number;
  filesMatched: number;
  truncated: boolean;
  matches: OccurrenceMatch[];
}

export interface FileDiffLine {
  type: "context" | "add" | "remove";
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface FileDiffResult {
  pathA: string;
  pathB: string;
  added: number;
  removed: number;
  unified: string;
  lines: FileDiffLine[];
}

export interface DuEntry {
  path: string;
  bytes: number;
  files: number;
}

export interface FileVersionInfo {
  version: number;
  seq: number;
  size: number;
  contentHash: string | null;
  storage: "none" | "inline" | "cas";
  mtimeMs: number;
}

export interface TrashEntry {
  id: string;
  originalPath: string;
  branch: string;
  deletedAtMs: number;
  deletedBy: string;
  size: number;
  type: "file" | "dir" | "symlink";
}

export interface PatchPreviewResult {
  ok: boolean;
  path: string;
  branch: string;
  hunksApplied: number;
  added: number;
  removed: number;
  unified: string;
  previewContent: string;
}

export interface ChecksumResult {
  path: string;
  branch: string;
  algorithm: "sha256";
  digest: string;
  size: number;
  version: number;
}

export interface WriteOptions {
  branch?: string;
  mode?: number;
  createParents?: boolean;
  expectedVersion?: number;
  /** Optional deduplication key: retrying a mutation with the same key returns the cached result without re-applying. */
  idempotencyKey?: string;
  actor?: ActorContext;
}

/** An extended attribute that a write sets in the same transaction as the file's bytes. */
export interface XattrWrite {
  /** The file or directory to tag. Leave out to tag the file being written. */
  path?: string;
  name: string;
  value: string;
}

export interface WriteFileOptions extends WriteOptions {
  /**
   * Extended attributes committed atomically with the write: either the bytes and every
   * attribute land, or nothing does. A `path` that does not exist fails the whole write.
   */
  xattrs?: XattrWrite[];
}

export interface ReadOptions {
  branch?: string;
  actor?: ActorContext;
}

/**
 * Simple bounded LRU cache for hot R2 CAS chunks (keeps hot reads inside the DO/process).
 */
class ChunkLru {
  private readonly map = new Map<string, Uint8Array>();
  private bytes = 0;
  private readonly maxBytes: number;
  hits = 0;
  misses = 0;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  get(key: string): Uint8Array | undefined {
    const val = this.map.get(key);
    if (!val) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: string, val: Uint8Array): void {
    if (this.maxBytes <= 0 || val.byteLength > this.maxBytes) return;
    const prev = this.map.get(key);
    if (prev) {
      this.bytes -= prev.byteLength;
      this.map.delete(key);
    }
    while (this.bytes + val.byteLength > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value!;
      const oldestVal = this.map.get(oldestKey)!;
      this.map.delete(oldestKey);
      this.bytes -= oldestVal.byteLength;
    }
    this.map.set(key, val);
    this.bytes += val.byteLength;
  }

  delete(key: string): void {
    const prev = this.map.get(key);
    if (prev) {
      this.bytes -= prev.byteLength;
      this.map.delete(key);
    }
  }
}

const ROOT_INO = 1;
const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder("utf-8", { fatal: false });

/**
 * LinuxVfsEngine — Production Linux/POSIX Virtual Filesystem over SQLite + Content-Addressable R2/S3.
 */
export class LinuxVfsEngine {
  readonly workspaceId: string;
  readonly tenantId: string;
  readonly config: McpfsConfig;
  private readonly sql: SqlAdapter;
  private readonly blobs: BlobStore;
  private readonly searchIndex: SearchIndexAdapter | null;
  private readonly inlineThreshold: number;
  private readonly cache: ChunkLru;
  private readonly onWatch?: (event: WatchEvent) => void;
  private readonly now: () => number;
  /**
   * Chunk hashes a write in progress has claimed, with a claim count. gc never deletes a
   * claimed chunk. Claims are taken synchronously before the write's first await on
   * storage, so gc either sees the claim or has already removed the chunk's row (and
   * the write then waits for that delete and uploads the chunk again).
   */
  private readonly chunkClaims = new Map<string, number>();
  /** Object deletes gc has committed to but not finished, by chunk hash. */
  private readonly pendingChunkDeletes = new Map<string, Promise<void>>();
  /** What opening this workspace did to its schema (versions, migrations run, orphan rows dropped). */
  schemaMigration!: MigrationReport;
  /**
   * Search index updates run one at a time, in the order the changes were made. Each
   * update reads the path as it stands when the update runs, so the index ends up
   * matching the filesystem even when an earlier update finishes late.
   */
  private indexQueue: Promise<void> = Promise.resolve();
  /** Tail of the queue of read-modify-write updates per `branch\0path`, so they run one at a time. */
  private readonly updateLocks = new Map<string, Promise<unknown>>();
  /** Tail of the queue of calls per idempotency key, so a key is checked and used by one call at a time. */
  private readonly idempotencyLocks = new Map<string, Promise<unknown>>();

  constructor(opts: VfsOptions) {
    this.workspaceId = opts.workspaceId;
    this.config = resolveMcpfsConfig({
      ...opts.config,
      tenantId: opts.tenantId ?? opts.config?.tenantId,
      inlineThresholdBytes: opts.inlineThresholdBytes ?? opts.config?.inlineThresholdBytes,
      hotCacheMaxBytes: opts.hotCacheMaxBytes ?? opts.config?.hotCacheMaxBytes,
    });
    this.tenantId = this.config.tenantId;
    this.sql = opts.sql;
    this.blobs = opts.blobs;
    this.searchIndex = opts.searchIndex ?? null;
    this.inlineThreshold = this.config.inlineThresholdBytes;
    this.cache = new ChunkLru(this.config.hotCacheMaxBytes);
    this.onWatch = opts.onWatch;
    this.now = opts.now ?? (() => Date.now());
    this.bootstrap();
  }

  private bootstrap(): void {
    this.schemaMigration = migrateSchema(this.sql);
    this.sql.transaction(() => {
      const defBranch = this.config.defaultBranch;
      const main = this.sql.first<BranchRow>("SELECT * FROM branches WHERE name = ?", defBranch);
      if (!main) {
        const ts = this.now();
        this.sql.run("INSERT OR IGNORE INTO workspace_meta (key, value) VALUES (?, ?)", "next_ino", "2");
        this.sql.run("INSERT OR IGNORE INTO workspace_meta (key, value) VALUES (?, ?)", "next_seq", "2");
        this.sql.run(
          "INSERT INTO branches (name, parent_id, base_seq, head_seq, created_at, created_by) VALUES (?, NULL, 0, 1, ?, ?)",
          defBranch,
          ts,
          "system",
        );
        const created = this.sql.first<BranchRow>("SELECT * FROM branches WHERE name = ?", defBranch)!;
        this.sql.run(
          `INSERT INTO inode_revs
           (branch_id, ino, seq, deleted, mode, uid, gid, size, nlink, version, content_hash, storage, inline_data, symlink_tgt, chunk_count, atime_ms, mtime_ms, ctime_ms)
           VALUES (?, ?, 1, 0, ?, 0, 0, 0, 2, 1, NULL, 'none', NULL, NULL, 0, ?, ?, ?)`,
          created.id,
          ROOT_INO,
          DEFAULT_DIR_MODE,
          ts,
          ts,
          ts,
        );
      }
    });
  }

  /* ==================== Sequence, Inode & Branch Chain Primitives ==================== */

  private nextSeq(): number {
    const row = this.sql.first<{ value: string }>("SELECT value FROM workspace_meta WHERE key = 'next_seq'");
    const n = row ? Number(row.value) : 2;
    this.sql.run("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES ('next_seq', ?)", String(n + 1));
    return n;
  }

  private nextIno(): number {
    const row = this.sql.first<{ value: string }>("SELECT value FROM workspace_meta WHERE key = 'next_ino'");
    const n = row ? Number(row.value) : 2;
    this.sql.run("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES ('next_ino', ?)", String(n + 1));
    return n;
  }

  /** Key prefix of chunks this workspace owns (and may delete). */
  private ownBlobPrefix(): string {
    const prefix = this.config.blobKeyPrefix;
    // "tenant" keeps the original key layout so existing buckets keep working.
    if (this.config.blobScope === "tenant") return `${prefix}/${this.tenantId}/blobs/`;
    return `${prefix}/${encodeKeySegment(this.tenantId)}/ws/${encodeKeySegment(this.workspaceId)}/blobs/`;
  }

  /** Key for a new chunk upload. Existing chunks keep the key recorded in `blobs.r2_key`. */
  private blobKey(hash: string): string {
    return `${this.ownBlobPrefix()}${hash}`;
  }

  /** True when gc may delete this object: workspace-scoped and under this workspace's prefix. */
  private ownsBlobKey(key: string): boolean {
    return this.config.blobScope === "workspace" && key.startsWith(this.ownBlobPrefix());
  }

  private getBranch(name = this.config.defaultBranch): BranchRow {
    const row = this.sql.first<BranchRow>("SELECT * FROM branches WHERE name = ?", name);
    if (!row) throw new PosixError("ENOENT", `branch '${name}' does not exist`);
    return row;
  }

  private getBranchById(id: number): BranchRow {
    const row = this.sql.first<BranchRow>("SELECT * FROM branches WHERE id = ?", id);
    if (!row) throw new PosixError("ENOENT", `branch id ${id} does not exist`);
    return row;
  }

  /**
   * Ordered ancestor slices from tip branch down to root `main`, freezing each parent at
   * `base_seq`. One recursive query instead of one query per ancestor. The line is never
   * cut short: a line that does not end at a root (a parent cycle or a missing parent)
   * is corruption and fails with EIO.
   */
  private branchChain(branch: BranchRow, atSeq?: number): BranchSlice[] {
    // A real line can't be longer than the branch table, so a longer walk is a cycle.
    // (Not maxForkDepth: lowering that setting must not make existing branches unreadable.)
    const walkCap = this.sql.first<{ n: number }>("SELECT COUNT(*) AS n FROM branches")!.n;
    const rows = this.sql.all<{ id: number; parent_id: number | null; base_seq: number; depth: number }>(
      `WITH RECURSIVE line(id, parent_id, base_seq, depth) AS (
         SELECT id, parent_id, base_seq, 0 FROM branches WHERE id = ?
         UNION ALL
         SELECT b.id, b.parent_id, b.base_seq, line.depth + 1
         FROM branches b JOIN line ON b.id = line.parent_id
         WHERE line.depth < ?
       )
       SELECT id, parent_id, base_seq, depth FROM line ORDER BY depth`,
      branch.id,
      walkCap,
    );
    const last = rows[rows.length - 1];
    if (!last || last.parent_id !== null) {
      throw new PosixError(
        "EIO",
        `branch '${branch.name}' has a broken ancestry line (a parent cycle or a missing parent)`,
      );
    }
    const slices: BranchSlice[] = [];
    let limit = atSeq ?? branch.head_seq;
    for (const r of rows) {
      slices.push({ branchId: r.id, maxSeq: limit });
      limit = r.base_seq;
    }
    return slices;
  }

  private readInodeAt(chain: BranchSlice[], ino: number): InodeRow | null {
    for (const s of chain) {
      const row = this.sql.first<InodeRow>(
        "SELECT * FROM inode_revs WHERE branch_id = ? AND ino = ? AND seq <= ? ORDER BY seq DESC LIMIT 1",
        s.branchId,
        ino,
        s.maxSeq,
      );
      if (row) return row.deleted ? null : row;
    }
    return null;
  }

  private readDentryAt(chain: BranchSlice[], parentIno: number, name: string): number | null {
    for (const s of chain) {
      const row = this.sql.first<DentryRow>(
        "SELECT * FROM dentry_revs WHERE branch_id = ? AND parent_ino = ? AND name = ? AND seq <= ? ORDER BY seq DESC LIMIT 1",
        s.branchId,
        parentIno,
        name,
        s.maxSeq,
      );
      if (row) return row.deleted || row.child_ino === null ? null : row.child_ino;
    }
    return null;
  }

  /** List all live `(name -> child_ino)` entries in a directory across the overlay branch chain. */
  private listDirEntriesAt(chain: BranchSlice[], parentIno: number): Map<string, number> {
    const resolved = new Map<string, number | null>();
    // Walk from tip to base: first sighting wins (including tombstones!)
    for (const s of chain) {
      const rows = this.sql.all<DentryRow>(
        `SELECT d1.* FROM dentry_revs d1
         INNER JOIN (
           SELECT name, MAX(seq) AS max_seq
           FROM dentry_revs
           WHERE branch_id = ? AND parent_ino = ? AND seq <= ?
           GROUP BY name
         ) d2 ON d1.name = d2.name AND d1.seq = d2.max_seq
         WHERE d1.branch_id = ? AND d1.parent_ino = ?`,
        s.branchId,
        parentIno,
        s.maxSeq,
        s.branchId,
        parentIno,
      );
      for (const r of rows) {
        if (!resolved.has(r.name)) {
          resolved.set(r.name, r.deleted || r.child_ino === null ? null : r.child_ino);
        }
      }
    }
    const live = new Map<string, number>();
    for (const [k, v] of resolved.entries()) {
      if (v !== null) live.set(k, v);
    }
    return live;
  }

  /** Resolve a path with authentic Linux symlink following & SYMLOOP_MAX loop detection. */
  private resolveAt(
    chain: BranchSlice[],
    rawPath: string,
    opts?: { followLastSymlink?: boolean; syscall?: string },
  ): { path: string; ino: number; inode: InodeRow; parentIno: number; name: string } {
    const followLast = opts?.followLastSymlink ?? true;
    let curPath = normalizePath(rawPath);
    let symlinksFollowed = 0;

    while (true) {
      if (curPath === "/") {
        const root = this.readInodeAt(chain, ROOT_INO);
        if (!root) throw new PosixError("ENOENT", "root inode missing", { path: "/", syscall: opts?.syscall });
        return { path: "/", ino: ROOT_INO, inode: root, parentIno: ROOT_INO, name: "/" };
      }

      const parts = splitPath(curPath);
      let curIno = ROOT_INO;
      let curInode = this.readInodeAt(chain, ROOT_INO)!;
      let restarted = false;

      for (let i = 0; i < parts.length; i++) {
        const seg = parts[i]!;
        const isLast = i === parts.length - 1;
        if (!isDir(curInode.mode)) {
          throw new PosixError("ENOTDIR", "not a directory", {
            path: "/" + parts.slice(0, i + 1).join("/"),
            syscall: opts?.syscall,
          });
        }
        const childIno = this.readDentryAt(chain, curIno, seg);
        if (childIno === null) {
          throw new PosixError("ENOENT", "no such file or directory", {
            path: curPath,
            syscall: opts?.syscall,
          });
        }
        const childInode = this.readInodeAt(chain, childIno);
        if (!childInode) {
          throw new PosixError("ENOENT", "no such file or directory", {
            path: curPath,
            syscall: opts?.syscall,
          });
        }

        if (isSymlink(childInode.mode) && (!isLast || followLast)) {
          symlinksFollowed++;
          if (symlinksFollowed > this.config.maxSymlinkDepth) {
            throw new PosixError("ELOOP", "too many levels of symbolic links", {
              path: rawPath,
              syscall: opts?.syscall,
            });
          }
          const linkDir = i === 0 ? "/" : "/" + parts.slice(0, i).join("/");
          const target = resolveSymlinkTarget(linkDir, childInode.symlink_tgt ?? "");
          const tail = parts.slice(i + 1);
          curPath = tail.length > 0 ? joinPath(target, ...tail) : target;
          restarted = true;
          break;
        }

        if (isLast) {
          return { path: curPath, ino: childIno, inode: childInode, parentIno: curIno, name: seg };
        }
        curIno = childIno;
        curInode = childInode;
      }

      if (!restarted) break;
    }

    throw new PosixError("ENOENT", "no such file or directory", { path: rawPath, syscall: opts?.syscall });
  }

  private toStat(row: InodeRow): Stat {
    return {
      ino: row.ino,
      mode: row.mode,
      modeString: formatMode(row.mode),
      type: fileTypeOf(row.mode),
      size: row.size,
      nlink: row.nlink,
      uid: row.uid,
      gid: row.gid,
      version: row.version,
      contentHash: row.content_hash,
      storage: row.storage,
      chunkCount: row.chunk_count,
      atimeMs: row.atime_ms,
      mtimeMs: row.mtime_ms,
      ctimeMs: row.ctime_ms,
    };
  }

  private bumpHeadSeq(branchId: number, seq: number): void {
    this.sql.run("UPDATE branches SET head_seq = ? WHERE id = ?", seq, branchId);
  }

  private writeInodeRev(branchId: number, seq: number, row: Omit<InodeRow, "branch_id" | "seq">): void {
    this.sql.run(
      `INSERT INTO inode_revs
       (branch_id, ino, seq, deleted, mode, uid, gid, size, nlink, version, content_hash, storage, inline_data, symlink_tgt, chunk_count, atime_ms, mtime_ms, ctime_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      branchId,
      row.ino,
      seq,
      row.deleted,
      row.mode,
      row.uid,
      row.gid,
      row.size,
      row.nlink,
      row.version,
      row.content_hash,
      row.storage,
      row.inline_data,
      row.symlink_tgt,
      row.chunk_count,
      row.atime_ms,
      row.mtime_ms,
      row.ctime_ms,
    );
  }

  private writeDentryRev(
    branchId: number,
    parentIno: number,
    name: string,
    seq: number,
    childIno: number | null,
    deleted: number,
  ): void {
    this.sql.run(
      `INSERT INTO dentry_revs (branch_id, parent_ino, name, seq, child_ino, deleted)
       VALUES (?, ?, ?, ?, ?, ?)`,
      branchId,
      parentIno,
      name,
      seq,
      childIno,
      deleted,
    );
  }

  private audit(actor: ActorContext, branch: string, op: string, path: string, detail?: string): void {
    this.sql.run(
      "INSERT INTO audit_log (ts_ms, agent, branch, op, path, detail) VALUES (?, ?, ?, ?, ?, ?)",
      this.now(),
      actor.agent,
      branch,
      op,
      path,
      detail ?? null,
    );
  }

  private emitWatch(
    seq: number,
    branch: string,
    event: WatchEvent["event"],
    path: string,
    actor: ActorContext,
    targetPath?: string,
    indexHint?: IndexHint,
  ): void {
    this.syncSearchIndex(branch, event, path, targetPath, indexHint);
    if (!this.onWatch) return;
    this.onWatch({
      seq,
      tsMs: this.now(),
      workspace: this.workspaceId,
      branch,
      event,
      path,
      targetPath,
      agent: actor.agent,
    });
  }

  /* ==================== Search index sync ==================== */

  /**
   * Resolves once every search index update queued so far has run. Writes already wait
   * for their own update; call this after other changes (rename, copy, fork, restore)
   * before searching, or hand it to `waitUntil` in a Worker.
   */
  flushSearchIndex(): Promise<void> {
    return this.indexQueue;
  }

  private queueIndex(work: (index: SearchIndexAdapter) => Promise<void>): Promise<void> {
    const index = this.searchIndex;
    if (!index) return this.indexQueue;
    // The index is best effort: a failed update never fails or blocks the filesystem change.
    this.indexQueue = this.indexQueue.then(() => work(index)).catch(() => {});
    return this.indexQueue;
  }

  /** Bring the index in line with one filesystem change, given as its watch event. */
  private syncSearchIndex(
    branch: string,
    event: WatchEvent["event"],
    path: string,
    targetPath?: string,
    hint?: IndexHint,
  ): void {
    if (!this.searchIndex) return;
    switch (event) {
      case "CREATE":
      case "MODIFY":
        // A restored trash entry or a new directory can hold a whole tree.
        void this.queueIndex((index) => this.indexTree(index, branch, path, hint));
        return;
      case "DELETE":
        void this.queueIndex((index) => this.removeTree(index, branch, path));
        return;
      case "RENAME":
        if (!targetPath) return;
        void this.queueIndex(async (index) => {
          await this.removeTree(index, branch, path);
          await this.indexTree(index, branch, targetPath);
        });
        return;
      case "FORK":
        // targetPath is the branch the fork was taken from.
        if (!targetPath) return;
        void this.queueIndex((index) => this.indexFork(index, targetPath, branch));
        return;
      default:
        // CHMOD and SNAPSHOT change no content. RESTORE is synced by restore() itself;
        // MERGE applies its changes through writeFile, rm, mkdir and symlink.
        return;
    }
  }

  /** Index the file at `path`, or every file under it, as they stand now; drop what is gone. */
  private async indexTree(index: SearchIndexAdapter, branchName: string, path: string, hint?: IndexHint): Promise<void> {
    let inode: InodeRow;
    let chain: BranchSlice[];
    // Fast path for a write: if nothing has changed on the branch since it committed,
    // the committed inode is what the path holds now, so skip resolving the path again.
    if (hint?.inode && hint.seq && this.headSeqOf(branchName) === hint.seq) {
      await this.indexInode(index, branchName, path, hint.inode, hint);
      if (hint.inode.nlink > 1) await this.indexOtherLinks(index, branchName, path, hint.inode.ino);
      return;
    }
    try {
      chain = this.branchChain(this.getBranch(branchName));
      inode = this.resolveAt(chain, path, { followLastSymlink: false, syscall: "index" }).inode;
    } catch {
      await this.removeTree(index, branchName, path);
      return;
    }
    if (!isDir(inode.mode)) {
      await this.indexInode(index, branchName, path, inode, hint);
      if (isFile(inode.mode) && inode.nlink > 1) await this.indexOtherLinks(index, branchName, path, inode.ino);
      return;
    }
    const visited: { path: string; inode: InodeRow }[] = [];
    this.walkAt(chain, path, inode.ino, visited);
    for (const entry of visited) {
      if (!isDir(entry.inode.mode)) await this.indexInode(index, branchName, entry.path, entry.inode);
    }
  }

  private headSeqOf(branchName: string): number | null {
    return this.sql.first<{ head_seq: number }>("SELECT head_seq FROM branches WHERE name = ?", branchName)?.head_seq ?? null;
  }

  /** A write through one hard link changes the content every other link shows. */
  private async indexOtherLinks(index: SearchIndexAdapter, branchName: string, path: string, ino: number): Promise<void> {
    const tree = this.snapshotTreeMap(this.branchChain(this.getBranch(branchName)));
    for (const [other, inode] of tree) {
      if (other !== path && inode.ino === ino) await this.indexInode(index, branchName, other, inode);
    }
  }

  private async indexInode(
    index: SearchIndexAdapter,
    branchName: string,
    path: string,
    inode: InodeRow,
    hint?: IndexHint,
  ): Promise<void> {
    if (!isFile(inode.mode) || inode.size > this.config.maxIndexBytes) {
      await index.remove(this.workspaceId, branchName, path);
      return;
    }
    let data: Uint8Array;
    try {
      data =
        hint && hint.contentHash === inode.content_hash && hint.data.byteLength === inode.size
          ? hint.data
          : await this.materializeInode(inode);
    } catch {
      // Unreadable content must not keep matching searches.
      await index.remove(this.workspaceId, branchName, path);
      return;
    }
    if (data.subarray(0, Math.min(data.byteLength, 4096)).includes(0)) {
      await index.remove(this.workspaceId, branchName, path);
      return;
    }
    const text = UTF8_DEC.decode(data);
    await index.upsert({
      workspace: this.workspaceId,
      branch: branchName,
      path,
      title: text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? basename(path),
      content: text,
      contentHash: inode.content_hash ?? "",
      size: data.byteLength,
      mtimeMs: inode.mtime_ms,
    });
  }

  private async removeTree(index: SearchIndexAdapter, branchName: string, path: string): Promise<void> {
    if (index.removeTree) await index.removeTree(this.workspaceId, branchName, path);
    else await index.remove(this.workspaceId, branchName, path);
  }

  /**
   * A fork starts with its source's files. Copy the source's documents when the adapter can,
   * then re-index the paths whose content differs from the source as it stands now (the
   * source may have changed since the fork, and its later updates are queued behind this one).
   */
  private async indexFork(index: SearchIndexAdapter, fromBranch: string, toBranch: string): Promise<void> {
    let forkTree: Map<string, InodeRow>;
    try {
      forkTree = this.snapshotTreeMap(this.branchChain(this.getBranch(toBranch)));
    } catch {
      return; // deleted again before the update ran; deleteBranch cleans up
    }
    if (!index.copyBranch) {
      for (const [path, inode] of forkTree) {
        if (!isDir(inode.mode)) await this.indexInode(index, toBranch, path, inode);
      }
      return;
    }
    await index.copyBranch(this.workspaceId, fromBranch, toBranch);
    let sourceTree = new Map<string, InodeRow>();
    try {
      sourceTree = this.snapshotTreeMap(this.branchChain(this.getBranch(fromBranch)));
    } catch {
      // source deleted: every path is re-indexed below
    }
    await this.reindexChanged(index, toBranch, sourceTree, forkTree);
  }

  /** Re-index every path whose file differs between two trees of the same branch. */
  private async reindexChanged(
    index: SearchIndexAdapter,
    branchName: string,
    before: Map<string, InodeRow>,
    after: Map<string, InodeRow>,
  ): Promise<void> {
    const sig = (r?: InodeRow) => (!r || isDir(r.mode) ? null : `${r.mode}:${r.content_hash}:${r.size}:${r.mtime_ms}`);
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      const was = before.get(path);
      const now = after.get(path);
      if (sig(was) === sig(now)) continue;
      if (now && !isDir(now.mode)) await this.indexInode(index, branchName, path, now);
      else if (was && !isDir(was.mode)) await index.remove(this.workspaceId, branchName, path);
    }
  }

  private checkWriteLock(branchId: number, path: string, actor: ActorContext): void {
    const ts = this.now();
    this.sql.run("DELETE FROM locks WHERE expires_at <= ?", ts);
    const conflict = this.sql.first<{ holder: string; mode: string }>(
      "SELECT holder, mode FROM locks WHERE branch_id = ? AND path = ? AND holder != ? AND expires_at > ?",
      branchId,
      path,
      actor.agent,
      ts,
    );
    if (conflict) {
      throw new PosixError("EAGAIN", `file locked (${conflict.mode}) by '${conflict.holder}'`, {
        path,
        syscall: "write",
      });
    }
  }

  /* ==================== POSIX Metadata Operations ==================== */

  stat(rawPath: string, opts?: ReadOptions): Stat {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "read", { path: norm, branch: branchName, syscall: "stat" });
    const chain = this.branchChain(this.getBranch(branchName));
    const res = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "stat" });
    return this.toStat(res.inode);
  }

  lstat(rawPath: string, opts?: ReadOptions): Stat {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "read", { path: norm, branch: branchName, syscall: "lstat" });
    const chain = this.branchChain(this.getBranch(branchName));
    const res = this.resolveAt(chain, norm, { followLastSymlink: false, syscall: "lstat" });
    return this.toStat(res.inode);
  }

  readlink(rawPath: string, opts?: ReadOptions): string {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "read", { path: norm, branch: branchName, syscall: "readlink" });
    const chain = this.branchChain(this.getBranch(branchName));
    const res = this.resolveAt(chain, norm, { followLastSymlink: false, syscall: "readlink" });
    if (!isSymlink(res.inode.mode)) {
      throw new PosixError("EINVAL", "invalid argument (not a symlink)", { path: norm, syscall: "readlink" });
    }
    return res.inode.symlink_tgt ?? "";
  }

  access(rawPath: string, mode: "read" | "write" = "read", opts?: ReadOptions): boolean {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, mode, { path: norm, branch: branchName, syscall: "access" });
    const chain = this.branchChain(this.getBranch(branchName));
    this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "access" });
    return true;
  }

  readdir(rawPath: string, opts?: ReadOptions): Dirent[] {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "read", { path: norm, branch: branchName, syscall: "readdir" });
    const chain = this.branchChain(this.getBranch(branchName));
    const dir = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "readdir" });
    if (!isDir(dir.inode.mode)) {
      throw new PosixError("ENOTDIR", "not a directory", { path: norm, syscall: "readdir" });
    }
    const entries = this.listDirEntriesAt(chain, dir.ino);
    const out: Dirent[] = [];
    for (const [name, childIno] of entries.entries()) {
      const child = this.readInodeAt(chain, childIno);
      if (!child) continue;
      out.push({
        name,
        path: joinPath(norm, name),
        ino: child.ino,
        type: fileTypeOf(child.mode),
        mode: child.mode,
        modeString: formatMode(child.mode),
        size: child.size,
        mtimeMs: child.mtime_ms,
        version: child.version,
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  /* ==================== POSIX Directory & Link Mutations ==================== */

  mkdir(
    rawPath: string,
    opts?: { branch?: string; recursive?: boolean; mode?: number; actor?: ActorContext },
  ): Stat {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "mkdir" });
    const dirMode = ((opts?.mode ?? 0o755) & 0o7777) | (DEFAULT_DIR_MODE & S_IFMT);

    let finalSeq = 0;
    const stat = this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      if (norm === "/") {
        if (opts?.recursive) return this.toStat(this.readInodeAt(this.branchChain(branch), ROOT_INO)!);
        throw new PosixError("EEXIST", "file exists", { path: "/", syscall: "mkdir" });
      }
      const parts = splitPath(norm);
      let parentIno = ROOT_INO;
      let lastCreated: InodeRow | null = null;
      const ts = this.now();

      for (let i = 0; i < parts.length; i++) {
        const seg = parts[i]!;
        const isLast = i === parts.length - 1;
        const partialPath = "/" + parts.slice(0, i + 1).join("/");
        const chain = this.branchChain(this.getBranchById(branch.id));
        const existingIno = this.readDentryAt(chain, parentIno, seg);

        if (existingIno !== null) {
          const existing = this.readInodeAt(chain, existingIno)!;
          if (isLast) {
            if (opts?.recursive && isDir(existing.mode)) {
              return this.toStat(existing);
            }
            throw new PosixError("EEXIST", "file exists", { path: partialPath, syscall: "mkdir" });
          }
          if (!isDir(existing.mode)) {
            throw new PosixError("ENOTDIR", "not a directory", { path: partialPath, syscall: "mkdir" });
          }
          parentIno = existingIno;
          continue;
        }

        if (!isLast && !opts?.recursive) {
          throw new PosixError("ENOENT", "no such file or directory", { path: partialPath, syscall: "mkdir" });
        }

        const seq = this.nextSeq();
        finalSeq = seq;
        const ino = this.nextIno();
        const row: Omit<InodeRow, "branch_id" | "seq"> = {
          ino,
          deleted: 0,
          mode: dirMode,
          uid: actor.uid ?? 0,
          gid: actor.gid ?? 0,
          size: 0,
          nlink: 2,
          version: 1,
          content_hash: null,
          storage: "none",
          inline_data: null,
          symlink_tgt: null,
          chunk_count: 0,
          atime_ms: ts,
          mtime_ms: ts,
          ctime_ms: ts,
        };
        this.writeInodeRev(branch.id, seq, row);
        this.writeDentryRev(branch.id, parentIno, seg, seq, ino, 0);
        // Bump parent directory mtime & nlink
        const parentRow = this.readInodeAt(chain, parentIno)!;
        this.writeInodeRev(branch.id, seq, {
          ...parentRow,
          nlink: parentRow.nlink + 1,
          mtime_ms: ts,
          ctime_ms: ts,
          version: parentRow.version + 1,
        });
        this.bumpHeadSeq(branch.id, seq);
        parentIno = ino;
        lastCreated = { ...row, branch_id: branch.id, seq };
      }

      this.audit(actor, branchName, "mkdir", norm);
      return this.toStat(lastCreated!);
    });

    if (finalSeq > 0) this.emitWatch(finalSeq, branchName, "CREATE", norm, actor);
    return stat;
  }

  rmdir(rawPath: string, opts?: { branch?: string; actor?: ActorContext }): void {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "rmdir" });
    if (norm === "/") throw new PosixError("EINVAL", "cannot remove root directory", { path: "/", syscall: "rmdir" });

    let seq = 0;
    this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      const chain = this.branchChain(branch);
      const target = this.resolveAt(chain, norm, { followLastSymlink: false, syscall: "rmdir" });
      if (!isDir(target.inode.mode)) {
        throw new PosixError("ENOTDIR", "not a directory", { path: norm, syscall: "rmdir" });
      }
      const children = this.listDirEntriesAt(chain, target.ino);
      if (children.size > 0) {
        throw new PosixError("ENOTEMPTY", "directory not empty", { path: norm, syscall: "rmdir" });
      }
      seq = this.nextSeq();
      const ts = this.now();
      this.writeDentryRev(branch.id, target.parentIno, target.name, seq, null, 1);
      this.writeInodeRev(branch.id, seq, { ...target.inode, deleted: 1, nlink: 0, ctime_ms: ts });
      const parentRow = this.readInodeAt(chain, target.parentIno)!;
      this.writeInodeRev(branch.id, seq, {
        ...parentRow,
        nlink: Math.max(2, parentRow.nlink - 1),
        mtime_ms: ts,
        ctime_ms: ts,
        version: parentRow.version + 1,
      });
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branchName, "rmdir", norm);
    });

    this.emitWatch(seq, branchName, "DELETE", norm, actor);
  }

  unlink(rawPath: string, opts?: { branch?: string; actor?: ActorContext }): void {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "unlink" });
    if (norm === "/") throw new PosixError("EISDIR", "is a directory", { path: "/", syscall: "unlink" });

    let seq = 0;
    this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      this.checkWriteLock(branch.id, norm, actor);
      const chain = this.branchChain(branch);
      const target = this.resolveAt(chain, norm, { followLastSymlink: false, syscall: "unlink" });
      if (isDir(target.inode.mode)) {
        throw new PosixError("EISDIR", "illegal operation on a directory", { path: norm, syscall: "unlink" });
      }
      seq = this.nextSeq();
      const ts = this.now();
      this.writeDentryRev(branch.id, target.parentIno, target.name, seq, null, 1);
      const nextLinks = Math.max(0, target.inode.nlink - 1);
      this.writeInodeRev(branch.id, seq, {
        ...target.inode,
        nlink: nextLinks,
        deleted: nextLinks === 0 ? 1 : 0,
        ctime_ms: ts,
        version: target.inode.version + 1,
      });
      const parentRow = this.readInodeAt(chain, target.parentIno)!;
      this.writeInodeRev(branch.id, seq, {
        ...parentRow,
        mtime_ms: ts,
        ctime_ms: ts,
        version: parentRow.version + 1,
      });
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branchName, "unlink", norm);
    });

    this.emitWatch(seq, branchName, "DELETE", norm, actor);
  }

  rm(rawPath: string, opts?: { branch?: string; recursive?: boolean; force?: boolean; actor?: ActorContext }): void {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "rm" });

    let stat: Stat;
    try {
      stat = this.lstat(norm, { branch: branchName, actor });
    } catch (e) {
      if (opts?.force && e instanceof PosixError && e.code === "ENOENT") return;
      throw e;
    }

    if (stat.type !== "dir") {
      this.unlink(norm, { branch: branchName, actor });
      return;
    }
    if (!opts?.recursive) {
      this.rmdir(norm, { branch: branchName, actor });
      return;
    }
    for (const child of this.readdir(norm, { branch: branchName, actor })) {
      this.rm(child.path, opts);
    }
    if (norm !== "/") this.rmdir(norm, { branch: branchName, actor });
  }

  symlink(target: string, linkPath: string, opts?: { branch?: string; actor?: ActorContext }): Stat {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(linkPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "symlink" });
    if (norm === "/") throw new PosixError("EEXIST", "file exists", { path: "/", syscall: "symlink" });

    let seq = 0;
    const st = this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      const chain = this.branchChain(branch);
      const parent = this.resolveAt(chain, dirname(norm), { followLastSymlink: true, syscall: "symlink" });
      if (!isDir(parent.inode.mode)) {
        throw new PosixError("ENOTDIR", "not a directory", { path: dirname(norm), syscall: "symlink" });
      }
      const name = basename(norm);
      if (this.readDentryAt(chain, parent.ino, name) !== null) {
        throw new PosixError("EEXIST", "file exists", { path: norm, syscall: "symlink" });
      }
      seq = this.nextSeq();
      const ino = this.nextIno();
      const ts = this.now();
      const row: Omit<InodeRow, "branch_id" | "seq"> = {
        ino,
        deleted: 0,
        mode: DEFAULT_LINK_MODE,
        uid: actor.uid ?? 0,
        gid: actor.gid ?? 0,
        size: UTF8_ENC.encode(target).byteLength,
        nlink: 1,
        version: 1,
        content_hash: null,
        storage: "none",
        inline_data: null,
        symlink_tgt: target,
        chunk_count: 0,
        atime_ms: ts,
        mtime_ms: ts,
        ctime_ms: ts,
      };
      this.writeInodeRev(branch.id, seq, row);
      this.writeDentryRev(branch.id, parent.ino, name, seq, ino, 0);
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branchName, "symlink", norm, `-> ${target}`);
      return this.toStat({ ...row, branch_id: branch.id, seq });
    });

    this.emitWatch(seq, branchName, "CREATE", norm, actor, target);
    return st;
  }

  link(existingPath: string, newPath: string, opts?: { branch?: string; actor?: ActorContext }): Stat {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const srcNorm = normalizePath(existingPath);
    const dstNorm = normalizePath(newPath);
    assertAccess(actor, "read", { path: srcNorm, branch: branchName, syscall: "link" });
    assertAccess(actor, "write", { path: dstNorm, branch: branchName, syscall: "link" });

    let seq = 0;
    const st = this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      const chain = this.branchChain(branch);
      const src = this.resolveAt(chain, srcNorm, { followLastSymlink: false, syscall: "link" });
      if (isDir(src.inode.mode)) {
        throw new PosixError("EACCES", "hard link not allowed for directory", { path: srcNorm, syscall: "link" });
      }
      const parent = this.resolveAt(chain, dirname(dstNorm), { followLastSymlink: true, syscall: "link" });
      if (!isDir(parent.inode.mode)) {
        throw new PosixError("ENOTDIR", "not a directory", { path: dirname(dstNorm), syscall: "link" });
      }
      const name = basename(dstNorm);
      if (this.readDentryAt(chain, parent.ino, name) !== null) {
        throw new PosixError("EEXIST", "file exists", { path: dstNorm, syscall: "link" });
      }
      seq = this.nextSeq();
      const ts = this.now();
      const updated: Omit<InodeRow, "branch_id" | "seq"> = {
        ...src.inode,
        nlink: src.inode.nlink + 1,
        ctime_ms: ts,
        version: src.inode.version + 1,
      };
      this.writeInodeRev(branch.id, seq, updated);
      this.writeDentryRev(branch.id, parent.ino, name, seq, src.ino, 0);
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branchName, "link", dstNorm, `hardlink -> ${srcNorm}`);
      return this.toStat({ ...updated, branch_id: branch.id, seq });
    });

    this.emitWatch(seq, branchName, "CREATE", dstNorm, actor);
    return st;
  }

  rename(oldPath: string, newPath: string, opts?: { branch?: string; actor?: ActorContext }): void {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const srcNorm = normalizePath(oldPath);
    const dstNorm = normalizePath(newPath);
    assertAccess(actor, "write", { path: srcNorm, branch: branchName, syscall: "rename" });
    assertAccess(actor, "write", { path: dstNorm, branch: branchName, syscall: "rename" });
    if (srcNorm === dstNorm) return;
    if (srcNorm === "/" || dstNorm === "/") {
      throw new PosixError("EINVAL", "cannot rename root directory", { path: srcNorm, syscall: "rename" });
    }
    if (dstNorm.startsWith(`${srcNorm}/`)) {
      throw new PosixError("EINVAL", "cannot move directory into itself", { path: dstNorm, syscall: "rename" });
    }

    let seq = 0;
    this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      this.checkWriteLock(branch.id, srcNorm, actor);
      this.checkWriteLock(branch.id, dstNorm, actor);
      const chain = this.branchChain(branch);
      const src = this.resolveAt(chain, srcNorm, { followLastSymlink: false, syscall: "rename" });
      const dstParent = this.resolveAt(chain, dirname(dstNorm), { followLastSymlink: true, syscall: "rename" });
      if (!isDir(dstParent.inode.mode)) {
        throw new PosixError("ENOTDIR", "not a directory", { path: dirname(dstNorm), syscall: "rename" });
      }
      const dstName = basename(dstNorm);
      const existingDstIno = this.readDentryAt(chain, dstParent.ino, dstName);
      seq = this.nextSeq();
      const ts = this.now();

      if (existingDstIno !== null && existingDstIno !== src.ino) {
        const existingDst = this.readInodeAt(chain, existingDstIno)!;
        if (isDir(existingDst.mode) && !isDir(src.inode.mode)) {
          throw new PosixError("EISDIR", "cannot overwrite directory with non-directory", {
            path: dstNorm,
            syscall: "rename",
          });
        }
        if (!isDir(existingDst.mode) && isDir(src.inode.mode)) {
          throw new PosixError("ENOTDIR", "cannot overwrite non-directory with directory", {
            path: dstNorm,
            syscall: "rename",
          });
        }
        if (isDir(existingDst.mode) && this.listDirEntriesAt(chain, existingDstIno).size > 0) {
          throw new PosixError("ENOTEMPTY", "directory not empty", { path: dstNorm, syscall: "rename" });
        }
        const remLinks = Math.max(0, existingDst.nlink - 1);
        this.writeInodeRev(branch.id, seq, {
          ...existingDst,
          nlink: remLinks,
          deleted: remLinks === 0 || isDir(existingDst.mode) ? 1 : 0,
          ctime_ms: ts,
        });
      }

      this.writeDentryRev(branch.id, src.parentIno, src.name, seq, null, 1);
      this.writeDentryRev(branch.id, dstParent.ino, dstName, seq, src.ino, 0);
      this.writeInodeRev(branch.id, seq, {
        ...src.inode,
        ctime_ms: ts,
        version: src.inode.version + 1,
      });
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branchName, "rename", srcNorm, `-> ${dstNorm}`);
    });

    this.emitWatch(seq, branchName, "RENAME", srcNorm, actor, dstNorm);
  }

  /** Instant O(1) Copy-on-Write file copy (shares immutable R2 CAS chunks / inline data). */
  copyFile(srcPath: string, dstPath: string, opts?: WriteOptions): Stat {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const srcNorm = normalizePath(srcPath);
    const dstNorm = normalizePath(dstPath);
    assertAccess(actor, "read", { path: srcNorm, branch: branchName, syscall: "copyFile" });
    assertAccess(actor, "write", { path: dstNorm, branch: branchName, syscall: "copyFile" });

    let seq = 0;
    const st = this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      const chain = this.branchChain(branch);
      const src = this.resolveAt(chain, srcNorm, { followLastSymlink: true, syscall: "copyFile" });
      if (!isFile(src.inode.mode)) {
        throw new PosixError("EISDIR", "source is not a regular file", { path: srcNorm, syscall: "copyFile" });
      }
      if (opts?.createParents) this.ensureParentsInTx(branch.id, dirname(dstNorm), actor);
      const freshChain = this.branchChain(this.getBranchById(branch.id));
      const dstParent = this.resolveAt(freshChain, dirname(dstNorm), { followLastSymlink: true, syscall: "copyFile" });
      if (!isDir(dstParent.inode.mode)) {
        throw new PosixError("ENOTDIR", "not a directory", { path: dirname(dstNorm), syscall: "copyFile" });
      }
      const dstName = basename(dstNorm);
      const existingIno = this.readDentryAt(freshChain, dstParent.ino, dstName);
      const ts = this.now();
      seq = this.nextSeq();
      let targetIno = existingIno;
      let nextVer = 1;
      if (existingIno !== null) {
        const ex = this.readInodeAt(freshChain, existingIno)!;
        if (isDir(ex.mode)) throw new PosixError("EISDIR", "destination is a directory", { path: dstNorm });
        nextVer = ex.version + 1;
      } else {
        targetIno = this.nextIno();
      }
      const row: Omit<InodeRow, "branch_id" | "seq"> = {
        ino: targetIno!,
        deleted: 0,
        mode: opts?.mode ? ((opts.mode & 0o7777) | (DEFAULT_FILE_MODE & S_IFMT)) : src.inode.mode,
        uid: actor.uid ?? src.inode.uid,
        gid: actor.gid ?? src.inode.gid,
        size: src.inode.size,
        nlink: 1,
        version: nextVer,
        content_hash: src.inode.content_hash,
        storage: src.inode.storage,
        inline_data: src.inode.inline_data,
        symlink_tgt: null,
        chunk_count: src.inode.chunk_count,
        atime_ms: ts,
        mtime_ms: ts,
        ctime_ms: ts,
      };
      this.writeInodeRev(branch.id, seq, row);
      if (existingIno === null) this.writeDentryRev(branch.id, dstParent.ino, dstName, seq, targetIno!, 0);
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branchName, "copy", dstNorm, `cow <- ${srcNorm}`);
      return this.toStat({ ...row, branch_id: branch.id, seq });
    });

    this.emitWatch(seq, branchName, "CREATE", dstNorm, actor);
    return st;
  }

  chmod(rawPath: string, mode: number, opts?: { branch?: string; actor?: ActorContext }): Stat {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "chmod" });

    let seq = 0;
    const st = this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      const chain = this.branchChain(branch);
      const target = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "chmod" });
      seq = this.nextSeq();
      const ts = this.now();
      const nextMode = (target.inode.mode & S_IFMT) | (mode & 0o7777);
      const updated: Omit<InodeRow, "branch_id" | "seq"> = {
        ...target.inode,
        mode: nextMode,
        ctime_ms: ts,
        version: target.inode.version + 1,
      };
      this.writeInodeRev(branch.id, seq, updated);
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branchName, "chmod", norm, `0o${(mode & 0o7777).toString(8)}`);
      return this.toStat({ ...updated, branch_id: branch.id, seq });
    });

    this.emitWatch(seq, branchName, "CHMOD", norm, actor);
    return st;
  }

  chown(rawPath: string, uid: number, gid: number, opts?: { branch?: string; actor?: ActorContext }): Stat {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "chown" });

    return this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      const chain = this.branchChain(branch);
      const target = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "chown" });
      const seq = this.nextSeq();
      const ts = this.now();
      const updated: Omit<InodeRow, "branch_id" | "seq"> = {
        ...target.inode,
        uid,
        gid,
        ctime_ms: ts,
        version: target.inode.version + 1,
      };
      this.writeInodeRev(branch.id, seq, updated);
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branchName, "chown", norm, `${uid}:${gid}`);
      return this.toStat({ ...updated, branch_id: branch.id, seq });
    });
  }

  utimes(rawPath: string, atimeMs: number, mtimeMs: number, opts?: { branch?: string; actor?: ActorContext }): Stat {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "utimes" });

    return this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      const chain = this.branchChain(branch);
      const target = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "utimes" });
      const seq = this.nextSeq();
      const updated: Omit<InodeRow, "branch_id" | "seq"> = {
        ...target.inode,
        atime_ms: atimeMs,
        mtime_ms: mtimeMs,
        ctime_ms: this.now(),
        version: target.inode.version + 1,
      };
      this.writeInodeRev(branch.id, seq, updated);
      this.bumpHeadSeq(branch.id, seq);
      return this.toStat({ ...updated, branch_id: branch.id, seq });
    });
  }

  /* ==================== POSIX File Read / Write / Range / Edit ==================== */

  private ensureParentsInTx(branchId: number, dirPath: string, actor: ActorContext): void {
    if (dirPath === "/") return;
    const parts = splitPath(dirPath);
    let parentIno = ROOT_INO;
    const ts = this.now();
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i]!;
      const chain = this.branchChain(this.getBranchById(branchId));
      const existing = this.readDentryAt(chain, parentIno, seg);
      if (existing !== null) {
        const node = this.readInodeAt(chain, existing)!;
        if (!isDir(node.mode)) {
          throw new PosixError("ENOTDIR", "not a directory", { path: "/" + parts.slice(0, i + 1).join("/") });
        }
        parentIno = existing;
        continue;
      }
      const seq = this.nextSeq();
      const ino = this.nextIno();
      this.writeInodeRev(branchId, seq, {
        ino,
        deleted: 0,
        mode: DEFAULT_DIR_MODE,
        uid: actor.uid ?? 0,
        gid: actor.gid ?? 0,
        size: 0,
        nlink: 2,
        version: 1,
        content_hash: null,
        storage: "none",
        inline_data: null,
        symlink_tgt: null,
        chunk_count: 0,
        atime_ms: ts,
        mtime_ms: ts,
        ctime_ms: ts,
      });
      this.writeDentryRev(branchId, parentIno, seg, seq, ino, 0);
      this.bumpHeadSeq(branchId, seq);
      parentIno = ino;
    }
  }

  /**
   * Blob-first crash-safe write path:
   *  1. For files <= inlineThreshold (16 KiB): hash in memory & store inline in SQLite (0 R2 calls).
   *  2. For files > inlineThreshold: split via FastCDC, skip chunks already in `blobs`,
   *     upload ONLY missing chunks to R2 with conditional `onlyIfAbsent` write.
   *  3. Commit inode + dentry + chunk manifest + `blobs` rows atomically in 1 SQLite tx,
   *     verifying `expectedVersion` (optimistic concurrency -> EAGAIN).
   */
  /**
   * The result stored under an idempotency key, or null when the key is unused. A key used for
   * another operation, branch or path, or for the same operation with different arguments, is
   * refused with EEXIST rather than replayed.
   */
  private lookupIdempotency<T>(claim: Omit<IdempotencyClaim, "shape" | "recorded">): { result: T } | null {
    const row = this.sql.first<{ op: string; branch: string; path: string; result_json: string; request_hash: string | null }>(
      "SELECT op, branch, path, result_json, request_hash FROM idempotency_keys WHERE key = ?",
      claim.key,
    );
    if (!row) return null;
    if (row.op !== claim.op || row.branch !== claim.branch || row.path !== claim.path) {
      throw new PosixError(
        "EEXIST",
        `idempotency key '${claim.key}' already used for ${row.op} on ${row.branch}:${row.path}`,
        { path: claim.path, syscall: claim.op },
      );
    }
    // Rows written before schema version 3 carry no hash and replay as before.
    if (row.request_hash !== null && row.request_hash !== claim.requestHash) {
      throw new PosixError(
        "EEXIST",
        `idempotency key '${claim.key}' already used for a different ${row.op} request on ${row.branch}:${row.path}`,
        { path: claim.path, syscall: claim.op },
      );
    }
    return { result: JSON.parse(row.result_json) as T };
  }

  /** Inside a commit: roll it back if another writer recorded this key first. */
  private assertKeyUnused(claim: IdempotencyClaim): void {
    if (this.sql.first("SELECT 1 AS hit FROM idempotency_keys WHERE key = ?", claim.key)) throw new IdempotentReplay();
  }

  private recordIdempotency(claim: IdempotencyClaim, result: unknown, seq: number | null): void {
    this.sql.run(
      `INSERT INTO idempotency_keys (key, op, branch, path, result_json, created_at, request_hash, seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      claim.key,
      claim.op,
      claim.branch,
      claim.path,
      JSON.stringify(result),
      this.now(),
      claim.requestHash,
      seq,
    );
    claim.recorded = true;
  }

  /**
   * Run a mutation at most once per idempotency key. A call with a key the workspace has
   * already seen for the same request gets the first result back and changes nothing.
   *
   * - Calls with the same key on this engine run one at a time, so the second sees the first's record.
   * - `run` gets a claim to hand to the write that commits the change. That write records the
   *   key in its own transaction, so another engine racing with the same key either sees the
   *   record and replays it, or rolls back and replays the winner's result.
   * - A mutation that commits nothing (an update that changed no bytes) or whose last write
   *   cannot carry the claim is recorded right after it returns.
   *
   * `request` lists the arguments that make two calls the same call: what gets written and the
   * version expected, not side options like `createParents` or `mode`. `shape` turns the stat
   * the write committed into the value the method returns.
   */
  private async once<T>(
    opts: WriteOptions | undefined,
    op: { name: string; branch: string; path: string; access?: string[]; request: readonly unknown[] },
    run: (claim: IdempotencyClaim | undefined) => Promise<Stat>,
    shape: (stat: Stat) => T,
  ): Promise<T> {
    const key = opts?.idempotencyKey;
    if (!key) return shape(await run(undefined));
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    // A caller who may not write here gets no stored result either.
    for (const path of op.access ?? [op.path]) {
      assertAccess(actor, "write", { path, branch: op.branch, syscall: op.name });
    }
    const requestHash = await requestHashOf(op.name, op.branch, op.path, op.request);
    const claim: IdempotencyClaim = {
      key,
      op: op.name,
      branch: op.branch,
      path: op.path,
      requestHash,
      shape,
      recorded: false,
    };
    return this.serialized(this.idempotencyLocks, key, async () => {
      const replay = this.lookupIdempotency<T>(claim);
      if (replay) return replay.result;
      let stat: Stat;
      try {
        stat = await run(claim);
      } catch (e) {
        if (!(e instanceof IdempotentReplay)) throw e;
        const winner = this.lookupIdempotency<T>(claim);
        if (!winner) throw new PosixError("EAGAIN", `idempotency key '${key}' changed during the write`, { path: op.path, syscall: op.name });
        return winner.result;
      }
      const out = shape(stat);
      if (!claim.recorded) {
        this.sql.transaction(() => {
          const winner = this.lookupIdempotency<T>(claim);
          if (!winner) this.recordIdempotency(claim, out, this.headSeqOf(op.branch));
        });
      }
      return out;
    });
  }

  /** Run `task` after every earlier task queued under the same key in `locks`. */
  private serialized<T>(locks: Map<string, Promise<unknown>>, key: string, task: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.catch(() => {});
    locks.set(key, tail);
    void tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return result;
  }

  async writeFile(rawPath: string, content: Uint8Array | string, opts?: WriteFileOptions): Promise<Stat> {
    const branch = opts?.branch ?? this.config.defaultBranch;
    const norm = normalizePath(rawPath);
    const data = typeof content === "string" ? UTF8_ENC.encode(content) : content;
    const xattrs = this.checkXattrWrites(norm, opts?.xattrs, "write");
    const request: unknown[] = [data, opts?.expectedVersion];
    if (xattrs.length) request.push(xattrs.map((x) => [x.path, x.name, x.value]));
    return this.once(
      opts,
      {
        name: "writeFile",
        branch,
        path: norm,
        access: [norm, ...xattrs.map((x) => x.path)],
        request,
      },
      (claim) => this.commitWrite(norm, data, opts, claim),
      (stat) => stat,
    );
  }

  /** Check extended attribute names and give every entry an absolute path. */
  private checkXattrWrites(target: string, entries: XattrWrite[] | undefined, syscall: string): Required<XattrWrite>[] {
    if (!entries?.length) return [];
    return entries.map((x) => {
      const path = x.path === undefined ? target : normalizePath(x.path);
      assertXattrName(x.name, path, syscall);
      if (typeof x.value !== "string") {
        throw new PosixError("EINVAL", "extended attribute value must be a string", { path, syscall });
      }
      return { path, name: x.name, value: x.value };
    });
  }

  /** The write itself. `claim`, when given, is recorded in the same transaction as the commit. */
  private async commitWrite(rawPath: string, data: Uint8Array, opts: WriteFileOptions | undefined, claim?: IdempotencyClaim): Promise<Stat> {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "write" });
    if (norm === "/") throw new PosixError("EISDIR", "cannot write to root directory", { path: "/", syscall: "write" });
    const xattrs = this.checkXattrWrites(norm, opts?.xattrs, "write");
    for (const x of xattrs) assertAccess(actor, "write", { path: x.path, branch: branchName, syscall: "setxattr" });

    const isInline = data.byteLength <= this.inlineThreshold;

    let contentHash: string;
    let chunkRecords: { ord: number; hash: string; offset: number; length: number; r2Key: string }[] = [];
    let releaseClaims: () => void = () => {};
    let stat: Stat;
    let finalSeq = 0;
    let committedRow: InodeRow | undefined;
    let isCreate = false;
    try {
      if (isInline) {
        contentHash = await sha256Hex(data);
      } else {
        const cdc = await chunkAndHash(data, {
          minSize: this.config.cdcMinSize,
          avgSize: this.config.cdcAvgSize,
          maxSize: this.config.cdcMaxSize,
        });
        contentHash = cdc.contentHash;
        // Claim every chunk before touching storage so a concurrent gc cannot delete one
        // this write is about to reference (see chunkClaims).
        releaseClaims = this.claimChunks(cdc.chunks.map((c) => c.hash));
        await this.awaitPendingChunkDeletes(cdc.chunks.map((c) => c.hash));
        // Upload only chunks the registry does not already hold (deduplicated within the file too).
        const uniqueMissing = new Map<string, Uint8Array>();
        for (const c of cdc.chunks) {
          if (uniqueMissing.has(c.hash)) continue;
          const hit = this.sql.first<{ hash: string }>("SELECT hash FROM blobs WHERE hash = ?", c.hash);
          if (!hit) uniqueMissing.set(c.hash, c.data);
        }
        await Promise.all(
          [...uniqueMissing.entries()].map(async ([hash, bytes]) => {
            const key = this.blobKey(hash);
            await this.blobs.put(key, bytes, { onlyIfAbsent: true });
            this.cache.set(hash, new Uint8Array(bytes));
          }),
        );
        chunkRecords = cdc.chunks.map((c, ord) => ({
          ord,
          hash: c.hash,
          offset: c.offset,
          length: c.length,
          r2Key: this.blobKey(c.hash),
        }));
      }

      stat = this.sql.transaction(() => {
        // First: if another engine already used this key, nothing below may run.
        if (claim) this.assertKeyUnused(claim);
        const branch = this.getBranch(branchName);
        this.checkWriteLock(branch.id, norm, actor);
        if (opts?.createParents) this.ensureParentsInTx(branch.id, dirname(norm), actor);

        const chain = this.branchChain(this.getBranchById(branch.id));
        const parent = this.resolveAt(chain, dirname(norm), { followLastSymlink: true, syscall: "write" });
        if (!isDir(parent.inode.mode)) {
          throw new PosixError("ENOTDIR", "not a directory", { path: dirname(norm), syscall: "write" });
        }
        const name = basename(norm);
        const existingIno = this.readDentryAt(chain, parent.ino, name);
        let targetIno: number;
        let prevInode: InodeRow | null = null;

        if (existingIno !== null) {
          const resolvedTarget = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "write" });
          if (isDir(resolvedTarget.inode.mode)) {
            throw new PosixError("EISDIR", "illegal operation on a directory", { path: norm, syscall: "write" });
          }
          prevInode = resolvedTarget.inode;
          targetIno = resolvedTarget.ino;
        } else {
          isCreate = true;
          targetIno = this.nextIno();
        }

        if (opts?.expectedVersion !== undefined) {
          const curVer = prevInode?.version ?? 0;
          if (curVer !== opts.expectedVersion) {
            throw new PosixError(
              "EAGAIN",
              `version conflict: expected ${opts.expectedVersion}, actual ${curVer}`,
              { path: norm, syscall: "write" },
            );
          }
        }

        const ts = this.now();
        const seq = this.nextSeq();
        finalSeq = seq;

        // Register newly uploaded blobs & manifest inside the same atomic SQLite transaction
        if (!isInline) {
          for (const c of chunkRecords) {
            this.sql.run(
              "INSERT OR IGNORE INTO blobs (hash, size, r2_key, created_at) VALUES (?, ?, ?, ?)",
              c.hash,
              c.length,
              c.r2Key,
              ts,
            );
            this.sql.run(
              `INSERT OR IGNORE INTO file_manifests (content_hash, ord, chunk_hash, offset_bytes, length_bytes)
               VALUES (?, ?, ?, ?, ?)`,
              contentHash,
              c.ord,
              c.hash,
              c.offset,
              c.length,
            );
          }
        }

        const mode = prevInode
          ? prevInode.mode
          : ((opts?.mode ?? 0o644) & 0o7777) | (DEFAULT_FILE_MODE & S_IFMT);

        const nextRow: Omit<InodeRow, "branch_id" | "seq"> = {
          ino: targetIno,
          deleted: 0,
          mode,
          uid: prevInode?.uid ?? actor.uid ?? 0,
          gid: prevInode?.gid ?? actor.gid ?? 0,
          size: data.byteLength,
          nlink: prevInode?.nlink ?? 1,
          version: (prevInode?.version ?? 0) + 1,
          content_hash: contentHash,
          storage: isInline ? "inline" : "cas",
          inline_data: isInline ? new Uint8Array(data) : null,
          symlink_tgt: null,
          chunk_count: isInline ? 0 : chunkRecords.length,
          atime_ms: ts,
          mtime_ms: ts,
          ctime_ms: ts,
        };

        this.writeInodeRev(branch.id, seq, nextRow);
        if (isCreate) {
          this.writeDentryRev(branch.id, parent.ino, name, seq, targetIno, 0);
          this.writeInodeRev(branch.id, seq, {
            ...parent.inode,
            mtime_ms: ts,
            ctime_ms: ts,
            version: parent.inode.version + 1,
          });
        }
        this.bumpHeadSeq(branch.id, seq);
        this.audit(actor, branchName, "write", norm, `${data.byteLength}B (${isInline ? "inline" : `${chunkRecords.length} chunks`})`);
        committedRow = { ...nextRow, branch_id: branch.id, seq };
        let lastSeq = seq;
        if (xattrs.length) {
          // Resolve against the chain as it is now, so a path the write just created is found.
          const after = this.branchChain(this.getBranchById(branch.id));
          for (const x of xattrs) {
            const ino = x.path === norm ? targetIno : this.resolveAt(after, x.path, { followLastSymlink: true, syscall: "setxattr" }).ino;
            lastSeq = this.nextSeq();
            this.sql.run(
              "INSERT INTO xattrs (branch_id, ino, name, seq, value, deleted) VALUES (?, ?, ?, ?, ?, 0)",
              branch.id,
              ino,
              x.name,
              lastSeq,
              x.value,
            );
            this.audit(actor, branchName, "setxattr", x.path, x.name);
          }
          this.bumpHeadSeq(branch.id, lastSeq);
        }
        const outStat = this.toStat(committedRow);
        if (claim) this.recordIdempotency(claim, claim.shape(outStat), lastSeq);
        return outStat;
      });

    } finally {
      releaseClaims();
    }

    this.emitWatch(finalSeq, branchName, isCreate ? "CREATE" : "MODIFY", norm, actor, undefined, {
      contentHash,
      data,
      inode: committedRow,
      seq: finalSeq,
    });
    // A write returns once the search index has it, so a search right after finds the new text.
    await this.flushSearchIndex();
    return stat;
  }

  /**
   * Read `[offset, offset + length)` of a file's bytes.
   *
   * Never fills gaps: if the stored data does not cover the requested range exactly
   * (missing inline bytes, a manifest with holes or overlaps, a missing or truncated
   * chunk) the read fails with EIO. Returning zeros would hand corrupted data to the
   * caller as if it were the file.
   */
  private async materializeInode(inode: InodeRow, offset = 0, length?: number): Promise<Uint8Array> {
    if (inode.size === 0 || offset >= inode.size) return new Uint8Array(0);
    const end = length !== undefined ? Math.min(inode.size, offset + Math.max(0, length)) : inode.size;
    if (end <= offset) return new Uint8Array(0);
    const corrupt = (why: string) =>
      new PosixError("EIO", `stored data for inode ${inode.ino} is incomplete: ${why}`, { syscall: "read" });

    if (inode.storage === "inline") {
      const buf = inode.inline_data;
      if (!buf || buf.byteLength !== inode.size) {
        throw corrupt(`inline data has ${buf?.byteLength ?? 0} bytes, expected ${inode.size}`);
      }
      return new Uint8Array(buf.subarray(offset, end));
    }

    if (inode.storage !== "cas" || !inode.content_hash) {
      throw corrupt(`storage '${inode.storage}' holds no bytes for a ${inode.size}-byte file`);
    }

    // Chunks are read from the key recorded when they were stored: older data may live
    // under a tenant-wide key, newer data under the workspace's own prefix.
    const manifest = this.sql.all<ManifestRow & { r2_key: string | null }>(
      `SELECT fm.*, b.r2_key FROM file_manifests fm
       LEFT JOIN blobs b ON b.hash = fm.chunk_hash
       WHERE fm.content_hash = ? ORDER BY fm.ord ASC`,
      inode.content_hash,
    );
    // The manifest must tile [0, size) exactly: contiguous, no gaps, no overlaps.
    let expectedOffset = 0;
    for (const m of manifest) {
      if (m.offset_bytes !== expectedOffset || m.length_bytes <= 0) {
        throw corrupt(`manifest chunk ${m.ord} starts at ${m.offset_bytes}, expected ${expectedOffset}`);
      }
      expectedOffset += m.length_bytes;
    }
    if (expectedOffset !== inode.size) {
      throw corrupt(`manifest covers ${expectedOffset} of ${inode.size} bytes`);
    }

    // Only read chunks that overlap [offset, end).
    const overlapping = manifest.filter((m) => m.offset_bytes + m.length_bytes > offset && m.offset_bytes < end);
    const fetched = await Promise.all(
      overlapping.map(async (m) => {
        const cached = this.cache.get(m.chunk_hash);
        if (!cached && !m.r2_key) throw corrupt(`chunk '${m.chunk_hash}' is not registered`);
        const data = cached ?? (await this.blobs.get(m.r2_key!));
        if (!data) throw corrupt(`chunk '${m.chunk_hash}' is missing from blob storage`);
        if (data.byteLength !== m.length_bytes) {
          throw corrupt(`chunk '${m.chunk_hash}' has ${data.byteLength} bytes, expected ${m.length_bytes}`);
        }
        if (!cached) this.cache.set(m.chunk_hash, data);
        return { m, data };
      }),
    );
    const out = new Uint8Array(end - offset);
    for (const { m, data } of fetched) {
      const sliceStart = Math.max(0, offset - m.offset_bytes);
      const sliceEnd = Math.min(m.length_bytes, end - m.offset_bytes);
      const destOffset = Math.max(0, m.offset_bytes - offset);
      out.set(data.subarray(sliceStart, sliceEnd), destOffset);
    }
    return out;
  }

  async readFile(rawPath: string, opts?: ReadOptions): Promise<Uint8Array> {
    return this.pread(rawPath, 0, undefined, opts);
  }

  async readText(rawPath: string, opts?: ReadOptions): Promise<string> {
    return UTF8_DEC.decode(await this.readFile(rawPath, opts));
  }

  async pread(rawPath: string, offset: number, length?: number, opts?: ReadOptions): Promise<Uint8Array> {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "read", { path: norm, branch: branchName, syscall: "read" });
    const chain = this.branchChain(this.getBranch(branchName));
    const res = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "read" });
    if (isDir(res.inode.mode)) {
      throw new PosixError("EISDIR", "illegal operation on a directory", { path: norm, syscall: "read" });
    }
    return this.materializeInode(res.inode, Math.max(0, offset), length);
  }

  /**
   * The one read-modify-write path. Reads the file's bytes and version from the same inode,
   * computes the new content, and writes it only if the file still has that version, so a
   * concurrent write is never silently overwritten.
   *
   * Updates to the same path through this engine run one at a time. On a version conflict
   * (a write from elsewhere landed in between):
   * - `retry: true` re-reads and applies the change again on top, up to a few times. For
   *   changes that mean the same thing on any content: append, prepend, pwrite, truncate,
   *   a regex replace.
   * - `retry: false` fails with EAGAIN. For edits that refer to lines or text the caller saw.
   * A caller that passes `expectedVersion` always gets exactly one attempt against that version.
   *
   * `update` gets the current bytes, or null when the file does not exist (only when
   * `allowMissing`; otherwise the read fails with ENOENT), and returns the new content,
   * or null to leave the file as it is. `claim` is an idempotency key from `once`, recorded
   * by the write that commits the change.
   */
  private async updateFile(
    rawPath: string,
    syscall: string,
    opts: WriteOptions | undefined,
    behavior: { retry: boolean; allowMissing: boolean },
    update: (current: Uint8Array | null) => Uint8Array | string | null,
    claim?: IdempotencyClaim,
  ): Promise<Stat> {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    const key = `${branchName}\0${norm}`;
    const pinned = opts?.expectedVersion;
    const attempts = pinned === undefined && behavior.retry ? UPDATE_RETRY_ATTEMPTS : 1;

    const run = async (): Promise<Stat> => {
      for (let attempt = 1; ; attempt++) {
        const current = await this.readForUpdate(norm, branchName, actor, syscall, behavior.allowMissing);
        if (pinned !== undefined && pinned !== current.version) {
          throw new PosixError("EAGAIN", `version conflict: expected ${pinned}, actual ${current.version}`, {
            path: norm,
            syscall,
          });
        }
        const next = update(current.data);
        if (next === null) return this.stat(norm, { branch: branchName, actor });
        try {
          const bytes = typeof next === "string" ? UTF8_ENC.encode(next) : next;
          return await this.commitWrite(
            norm,
            bytes,
            { ...opts, branch: branchName, actor, expectedVersion: current.version, idempotencyKey: undefined, xattrs: undefined },
            claim,
          );
        } catch (e) {
          if (!(attempt < attempts && e instanceof PosixError && e.code === "EAGAIN")) throw e;
          // A short random wait so two writers retrying in step do not keep colliding.
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 2 ** attempt));
        }
      }
    };

    return this.serialized(this.updateLocks, key, run);
  }

  /** A file's bytes and version, read from one inode so the two always agree. Version 0 = missing. */
  private async readForUpdate(
    norm: string,
    branchName: string,
    actor: ActorContext,
    syscall: string,
    allowMissing: boolean,
  ): Promise<{ data: Uint8Array | null; version: number }> {
    assertAccess(actor, "read", { path: norm, branch: branchName, syscall });
    const chain = this.branchChain(this.getBranch(branchName));
    let inode: InodeRow;
    try {
      inode = this.resolveAt(chain, norm, { followLastSymlink: true, syscall }).inode;
    } catch (e) {
      if (allowMissing && e instanceof PosixError && e.code === "ENOENT") return { data: null, version: 0 };
      throw e;
    }
    if (isDir(inode.mode)) {
      throw new PosixError("EISDIR", "illegal operation on a directory", { path: norm, syscall });
    }
    return { data: await this.materializeInode(inode), version: inode.version };
  }

  async pwrite(rawPath: string, chunk: Uint8Array, offset: number, opts?: WriteOptions): Promise<Stat> {
    if (offset < 0) throw new PosixError("EINVAL", "negative offset", { path: rawPath, syscall: "pwrite" });
    return this.once(
      opts,
      { name: "pwrite", branch: this.branchOf(opts), path: normalizePath(rawPath), request: [chunk, offset, opts?.expectedVersion] },
      (claim) =>
        this.updateFile(
          rawPath,
          "pwrite",
          opts,
          { retry: true, allowMissing: true },
          (existing) => {
            const cur = existing ?? new Uint8Array(0);
            const merged = new Uint8Array(Math.max(cur.byteLength, offset + chunk.byteLength));
            merged.set(cur, 0);
            merged.set(chunk, offset);
            return merged;
          },
          claim,
        ),
      (stat) => stat,
    );
  }

  async appendFile(rawPath: string, content: Uint8Array | string, opts?: WriteOptions): Promise<Stat> {
    const chunk = typeof content === "string" ? UTF8_ENC.encode(content) : content;
    return this.once(
      opts,
      { name: "appendFile", branch: this.branchOf(opts), path: normalizePath(rawPath), request: [chunk, opts?.expectedVersion] },
      (claim) =>
        this.updateFile(
          rawPath,
          "append",
          opts,
          { retry: true, allowMissing: true },
          (existing) => {
            const cur = existing ?? new Uint8Array(0);
            const next = new Uint8Array(cur.byteLength + chunk.byteLength);
            next.set(cur, 0);
            next.set(chunk, cur.byteLength);
            return next;
          },
          claim,
        ),
      (stat) => stat,
    );
  }

  async truncate(rawPath: string, length = 0, opts?: WriteOptions): Promise<Stat> {
    if (length < 0) throw new PosixError("EINVAL", "negative length", { path: rawPath, syscall: "truncate" });
    return this.once(
      opts,
      { name: "truncate", branch: this.branchOf(opts), path: normalizePath(rawPath), request: [length, opts?.expectedVersion] },
      (claim) =>
        this.updateFile(
          rawPath,
          "truncate",
          opts,
          { retry: true, allowMissing: false },
          (existing) => {
            const cur = existing ?? new Uint8Array(0);
            const next = new Uint8Array(length);
            next.set(cur.subarray(0, Math.min(cur.byteLength, length)), 0);
            return next;
          },
          claim,
        ),
      (stat) => stat,
    );
  }

  private branchOf(opts: { branch?: string } | undefined): string {
    return opts?.branch ?? this.config.defaultBranch;
  }

  /** Atomic search-and-replace patch inside a text file (with optimistic version guard). */
  async editFile(
    rawPath: string,
    oldString: string,
    newString: string,
    opts?: WriteOptions & { replaceAll?: boolean },
  ): Promise<{ stat: Stat; replacements: number }> {
    const branch = this.branchOf(opts);
    const norm = normalizePath(rawPath);
    let replacements = 0;
    return this.once(
      opts,
      { name: "editFile", branch, path: norm, request: [oldString, newString, opts?.replaceAll ?? false, opts?.expectedVersion] },
      (claim) => this.updateFile(norm, "edit", opts, { retry: false, allowMissing: false }, (bytes) => {
      const text = UTF8_DEC.decode(bytes!);
      if (!oldString || !text.includes(oldString)) {
        throw new PosixError("EINVAL", "target text not found in file", { path: norm, syscall: "edit" });
      }
      if (opts?.replaceAll) {
        const parts = text.split(oldString);
        replacements = parts.length - 1;
        return parts.join(newString);
      }
      replacements = 1;
      // A function replacement keeps `$&` and friends in newString literal.
      return text.replace(oldString, () => newString);
    }, claim),
      (stat) => ({ stat, replacements }),
    );
  }

  /* ==================== Linux Search Tools: find, glob, grep, tree ==================== */

  /**
   * Lists everything under a directory, depth first and in name order (the order `find`
   * prints). Iterative, so a deep tree cannot overflow the stack. `maxDepth` counts
   * directory levels below `dirPath`; with no limit it walks the whole tree. A
   * directory is only expanded once, so damaged data with a cycle cannot loop forever.
   */
  private walkAt(
    chain: BranchSlice[],
    dirPath: string,
    dirIno: number,
    out: { path: string; inode: InodeRow }[],
    maxDepth = Number.POSITIVE_INFINITY,
  ): void {
    const expanded = new Set<number>([dirIno]);
    const pending: { path: string; ino: number; depth: number }[] = [];
    const pushChildren = (path: string, ino: number, depth: number) => {
      const entries = this.listDirEntriesAt(chain, ino);
      const names = [...entries.keys()].sort().reverse();
      for (const name of names) pending.push({ path: joinPath(path, name), ino: entries.get(name)!, depth });
    };
    pushChildren(dirPath, dirIno, 0);
    while (pending.length > 0) {
      const { path, ino, depth } = pending.pop()!;
      const child = this.readInodeAt(chain, ino);
      if (!child) continue;
      out.push({ path, inode: child });
      if (isDir(child.mode) && depth + 1 <= maxDepth && !expanded.has(ino)) {
        expanded.add(ino);
        pushChildren(path, ino, depth + 1);
      }
    }
  }

  find(
    rootPath = "/",
    opts?: ReadOptions & { pattern?: string; type?: "file" | "dir" | "symlink"; maxDepth?: number },
  ): Dirent[] {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rootPath);
    assertAccess(actor, "read", { path: norm, branch: branchName, syscall: "find" });
    const chain = this.branchChain(this.getBranch(branchName));
    const start = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "find" });
    if (!isDir(start.inode.mode)) {
      throw new PosixError("ENOTDIR", "not a directory", { path: norm, syscall: "find" });
    }
    const visited: { path: string; inode: InodeRow }[] = [];
    this.walkAt(chain, norm, start.ino, visited, opts?.maxDepth);
    const re = opts?.pattern ? globToRegExp(opts.pattern) : null;

    return visited
      .filter(({ path, inode }) => {
        if (opts?.type && fileTypeOf(inode.mode) !== opts.type) return false;
        if (re && !re.test(path)) return false;
        return true;
      })
      .map(({ path, inode }) => ({
        name: basename(path),
        path,
        ino: inode.ino,
        type: fileTypeOf(inode.mode),
        mode: inode.mode,
        modeString: formatMode(inode.mode),
        size: inode.size,
        mtimeMs: inode.mtime_ms,
        version: inode.version,
      }));
  }

  async grep(
    pattern: string,
    opts?: ReadOptions & {
      rootPath?: string;
      glob?: string;
      ignoreCase?: boolean;
      maxMatches?: number;
    },
  ): Promise<GrepMatch[]> {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const root = normalizePath(opts?.rootPath ?? "/");
    assertAccess(actor, "read", { path: root, branch: branchName, syscall: "grep" });

    const flags = opts?.ignoreCase ? "gi" : "g";
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, flags);
    } catch {
      throw new PosixError("EINVAL", `invalid regex pattern '${pattern}'`, { syscall: "grep" });
    }

    const files = this.find(root, { branch: branchName, actor, type: "file", pattern: opts?.glob });
    const limit = opts?.maxMatches ?? 200;
    const matches: GrepMatch[] = [];

    for (const f of files) {
      if (matches.length >= limit) break;
      const bytes = await this.readFile(f.path, { branch: branchName, actor });
      // Skip binary blobs (null byte in first 4 KiB)
      const probe = bytes.subarray(0, Math.min(bytes.byteLength, 4096));
      if (probe.includes(0)) continue;
      const { lines } = splitLines(UTF8_DEC.decode(bytes));
      for (let ln = 0; ln < lines.length && matches.length < limit; ln++) {
        const line = lines[ln]!;
        regex.lastIndex = 0;
        const m = regex.exec(line);
        if (m) {
          matches.push({
            path: f.path,
            line: ln + 1,
            column: m.index + 1,
            text: line.length > 240 ? `${line.slice(0, 240)}...` : line,
          });
        }
      }
    }
    return matches;
  }

  tree(rootPath = "/", opts?: ReadOptions & { maxDepth?: number }): string {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rootPath);
    assertAccess(actor, "read", { path: norm, branch: branchName, syscall: "tree" });
    const chain = this.branchChain(this.getBranch(branchName));
    const start = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "tree" });
    if (!isDir(start.inode.mode)) return norm;

    const lines = [norm];
    const maxDepth = opts?.maxDepth ?? 8;

    const render = (ino: number, prefix: string, depth: number) => {
      if (depth >= maxDepth) return;
      const entries = [...this.listDirEntriesAt(chain, ino).entries()].sort((a, b) => a[0].localeCompare(b[0]));
      entries.forEach(([name, childIno], idx) => {
        const last = idx === entries.length - 1;
        const child = this.readInodeAt(chain, childIno);
        if (!child) return;
        const connector = last ? "└── " : "├── ";
        const suffix = isDir(child.mode) ? "/" : isSymlink(child.mode) ? ` -> ${child.symlink_tgt}` : "";
        lines.push(`${prefix}${connector}${name}${suffix}`);
        if (isDir(child.mode)) {
          render(childIno, prefix + (last ? "    " : "│   "), depth + 1);
        }
      });
    };
    render(start.ino, "", 0);
    return lines.join("\n");
  }

  /* ==================== O(1) CoW Forking, Snapshots, Rollback, Diff & 3-Way Merge ==================== */

  /** O(1) Copy-on-Write workspace branch fork — 1 SQLite INSERT, zero copied files or R2 blobs. */
  fork(sourceBranch: string, newBranch: string, opts?: { actor?: ActorContext }): BranchInfo {
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    assertAccess(actor, "write", { branch: sourceBranch, syscall: "fork" });
    if (!/^[a-zA-Z0-9._/-]{1,80}$/.test(newBranch)) {
      throw new PosixError("EINVAL", `invalid branch name '${newBranch}'`, { syscall: "fork" });
    }

    const info = this.sql.transaction(() => {
      const src = this.getBranch(sourceBranch);
      const exists = this.sql.first<BranchRow>("SELECT * FROM branches WHERE name = ?", newBranch);
      if (exists) throw new PosixError("EEXIST", `branch '${newBranch}' already exists`, { syscall: "fork" });
      // The chain includes main (depth 0), so the new branch's depth is its length.
      const depth = this.branchChain(src).length;
      if (depth > this.config.maxForkDepth) {
        throw new PosixError(
          "EMLINK",
          `'${sourceBranch}' is already ${depth - 1} forks deep and maxForkDepth is ${this.config.maxForkDepth}; fork from a shallower branch or raise maxForkDepth`,
          { syscall: "fork" },
        );
      }

      const ts = this.now();
      this.sql.run(
        "INSERT INTO branches (name, parent_id, base_seq, head_seq, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)",
        newBranch,
        src.id,
        src.head_seq,
        src.head_seq,
        ts,
        actor.agent,
      );
      const created = this.getBranch(newBranch);
      this.audit(actor, newBranch, "fork", "/", `from ${sourceBranch}@${src.head_seq}`);
      return {
        id: created.id,
        name: created.name,
        parentBranch: sourceBranch,
        baseSeq: created.base_seq,
        headSeq: created.head_seq,
        createdAtMs: created.created_at,
        createdBy: created.created_by,
      };
    });

    this.emitWatch(info.headSeq, newBranch, "FORK", "/", actor, sourceBranch);
    return info;
  }

  /** All branches; an actor with a branch allowlist sees only those branches. */
  listBranches(opts?: { actor?: ActorContext }): BranchInfo[] {
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    assertAccess(actor, "read", { syscall: "listBranches" });
    const rows = this.sql.all<BranchRow>("SELECT * FROM branches ORDER BY id ASC");
    const byId = new Map(rows.map((r) => [r.id, r.name]));
    return rows.filter((r) => branchAllowed(actor, r.name)).map((r) => ({
      id: r.id,
      name: r.name,
      parentBranch: r.parent_id !== null ? (byId.get(r.parent_id) ?? null) : null,
      baseSeq: r.base_seq,
      headSeq: r.head_seq,
      createdAtMs: r.created_at,
      createdBy: r.created_by,
    }));
  }

  deleteBranch(name: string, opts?: { actor?: ActorContext }): void {
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    assertAccess(actor, "write", { branch: name, syscall: "deleteBranch" });
    if (name === this.config.defaultBranch) throw new PosixError("EINVAL", `cannot delete default branch '${name}'`, { syscall: "deleteBranch" });
    // Without removeBranch the index can only drop the branch's documents path by path.
    const filesBefore =
      this.searchIndex && !this.searchIndex.removeBranch
        ? this.snapshotTreeMap(this.branchChain(this.getBranch(name)))
        : this.searchIndex
          ? new Map<string, InodeRow>()
          : null;

    this.sql.transaction(() => {
      const b = this.getBranch(name);
      const child = this.sql.first<{ id: number }>("SELECT id FROM branches WHERE parent_id = ? LIMIT 1", b.id);
      if (child) {
        throw new PosixError("ENOTEMPTY", `branch '${name}' has child forks`, { syscall: "deleteBranch" });
      }
      const snap = this.sql.first<{ name: string }>("SELECT name FROM snapshots WHERE branch_id = ? LIMIT 1", b.id);
      if (snap) {
        throw new PosixError("ENOTEMPTY", `branch '${name}' is referenced by snapshot '${snap.name}'`, {
          syscall: "deleteBranch",
        });
      }
      // The schema cascades these deletes too; doing them here keeps a SqlAdapter that runs
      // without foreign key enforcement just as clean.
      for (const table of ["locks", "xattrs", "trash_entries", "dentry_revs", "inode_revs"]) {
        this.sql.run(`DELETE FROM ${table} WHERE branch_id = ?`, b.id);
      }
      this.sql.run("DELETE FROM merges WHERE source_branch_id = ? OR target_branch_id = ?", b.id, b.id);
      this.sql.run("DELETE FROM branches WHERE id = ?", b.id);
      // A key used on this branch must not replay a result from a branch that no longer exists
      // when a new branch takes the same name.
      this.sql.run("DELETE FROM idempotency_keys WHERE branch = ?", name);
      this.audit(actor, name, "delete_branch", "/");
    });
    if (filesBefore) {
      void this.queueIndex(async (index) => {
        if (index.removeBranch) {
          await index.removeBranch(this.workspaceId, name);
          return;
        }
        for (const [path, inode] of filesBefore) {
          if (!isDir(inode.mode)) await index.remove(this.workspaceId, name, path);
        }
      });
    }
  }

  /** O(1) immutable named snapshot of a branch's current root state. */
  snapshot(name: string, opts?: { branch?: string; message?: string; actor?: ActorContext }): SnapshotInfo {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    assertAccess(actor, "write", { branch: branchName, syscall: "snapshot" });
    if (!/^[a-zA-Z0-9._:/-]{1,80}$/.test(name)) {
      throw new PosixError("EINVAL", `invalid snapshot name '${name}'`, { syscall: "snapshot" });
    }

    const info = this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      const exists = this.sql.first<{ name: string }>("SELECT name FROM snapshots WHERE name = ?", name);
      if (exists) throw new PosixError("EEXIST", `snapshot '${name}' already exists`, { syscall: "snapshot" });
      const ts = this.now();
      this.sql.run(
        "INSERT INTO snapshots (name, branch_id, seq, message, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)",
        name,
        branch.id,
        branch.head_seq,
        opts?.message ?? "",
        ts,
        actor.agent,
      );
      this.audit(actor, branchName, "snapshot", "/", `${name}@${branch.head_seq}`);
      return {
        name,
        branch: branchName,
        seq: branch.head_seq,
        message: opts?.message ?? "",
        createdAtMs: ts,
        createdBy: actor.agent,
      };
    });

    this.emitWatch(info.seq, branchName, "SNAPSHOT", "/", actor, name);
    return info;
  }

  /** All snapshots; an actor with a branch allowlist sees only snapshots of those branches. */
  listSnapshots(opts?: { actor?: ActorContext }): SnapshotInfo[] {
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    assertAccess(actor, "read", { syscall: "listSnapshots" });
    const rows = this.sql.all<{
      name: string;
      branch_name: string;
      seq: number;
      message: string;
      created_at: number;
      created_by: string;
    }>(
      `SELECT s.name, b.name AS branch_name, s.seq, s.message, s.created_at, s.created_by
       FROM snapshots s JOIN branches b ON b.id = s.branch_id
       ORDER BY s.created_at DESC`,
    );
    return rows.filter((r) => branchAllowed(actor, r.branch_name)).map((r) => ({
      name: r.name,
      branch: r.branch_name,
      seq: r.seq,
      message: r.message,
      createdAtMs: r.created_at,
      createdBy: r.created_by,
    }));
  }

  /**
   * Roll a branch back to a named snapshot.
   *
   * Restore appends: it writes one new revision that makes every inode, directory entry
   * and xattr changed since the snapshot look as it did at the snapshot. Nothing is
   * deleted, so newer snapshots, forks taken after the snapshot and file history stay
   * valid, and restoring a newer snapshot undoes the restore.
   */
  restore(snapshotName: string, opts?: { actor?: ActorContext }): SnapshotInfo {
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const snap = this.sql.first<{
      name: string;
      branch_id: number;
      seq: number;
      message: string;
      created_at: number;
      created_by: string;
    }>("SELECT * FROM snapshots WHERE name = ?", snapshotName);
    if (!snap) throw new PosixError("ENOENT", `snapshot '${snapshotName}' not found`, { syscall: "restore" });

    const branchName = this.getBranchById(snap.branch_id).name;
    assertAccess(actor, "write", { branch: branchName, syscall: "restore" });
    // Restore rewinds many paths at once and its watch event names none, so diff the tree.
    const treeBefore = this.searchIndex
      ? this.snapshotTreeMap(this.branchChain(this.getBranchById(snap.branch_id)))
      : null;

    let seq = 0;
    this.sql.transaction(() => {
      const branch = this.getBranchById(snap.branch_id);
      const bid = branch.id;
      const atSnap = this.branchChain(branch, snap.seq);
      const ts = this.now();

      const inos = this.sql.all<{ ino: number }>(
        "SELECT DISTINCT ino FROM inode_revs WHERE branch_id = ? AND seq > ? AND seq <= ?",
        bid,
        snap.seq,
        branch.head_seq,
      );
      const dentries = this.sql.all<{ parent_ino: number; name: string }>(
        "SELECT DISTINCT parent_ino, name FROM dentry_revs WHERE branch_id = ? AND seq > ? AND seq <= ?",
        bid,
        snap.seq,
        branch.head_seq,
      );
      const xattrKeys = this.sql.all<{ ino: number; name: string }>(
        "SELECT DISTINCT ino, name FROM xattrs WHERE branch_id = ? AND seq > ? AND seq <= ?",
        bid,
        snap.seq,
        branch.head_seq,
      );

      if (inos.length + dentries.length + xattrKeys.length > 0) {
        seq = this.nextSeq();
        for (const { ino } of inos) {
          const then = this.latestInodeRevAt(atSnap, ino);
          if (then) {
            this.writeInodeRev(bid, seq, then);
          } else {
            // Created after the snapshot: tombstone it, keeping its last shape.
            const now = this.latestInodeRevAt(this.branchChain(branch), ino)!;
            this.writeInodeRev(bid, seq, { ...now, deleted: 1, ctime_ms: ts });
          }
        }
        for (const d of dentries) {
          const child = this.readDentryAt(atSnap, d.parent_ino, d.name);
          this.writeDentryRev(bid, d.parent_ino, d.name, seq, child, child === null ? 1 : 0);
        }
        for (const x of xattrKeys) {
          const then = this.xattrAt(atSnap, x.ino, x.name);
          this.sql.run(
            "INSERT INTO xattrs (branch_id, ino, name, seq, value, deleted) VALUES (?, ?, ?, ?, ?, ?)",
            bid,
            x.ino,
            x.name,
            seq,
            then,
            then === null ? 1 : 0,
          );
        }
        this.bumpHeadSeq(bid, seq);
      }

      this.reconcileTrash(bid, ts);
      // Writes made after the snapshot were rewound; let an agent's retry apply them again.
      // Keys carry their commit's seq; rows from before schema version 3 fall back to time.
      this.sql.run(
        "DELETE FROM idempotency_keys WHERE branch = ? AND (seq > ? OR (seq IS NULL AND created_at > ?))",
        branch.name,
        snap.seq,
        snap.created_at,
      );
      // A merge the restore rewound no longer counts as the starting point of the next one.
      this.sql.run(
        "DELETE FROM merges WHERE (target_branch_id = ? AND target_seq > ?) OR (source_branch_id = ? AND source_seq > ?)",
        bid,
        snap.seq,
        bid,
        snap.seq,
      );
      this.audit(actor, branch.name, "restore", "/", `${snapshotName}@${snap.seq}`);
    });

    this.emitWatch(seq || snap.seq, branchName, "RESTORE", "/", actor, snapshotName);
    if (treeBefore) {
      void this.queueIndex((index) =>
        this.reindexChanged(index, branchName, treeBefore, this.snapshotTreeMap(this.branchChain(this.getBranch(branchName)))),
      );
    }
    return {
      name: snap.name,
      branch: branchName,
      seq: snap.seq,
      message: snap.message,
      createdAtMs: snap.created_at,
      createdBy: snap.created_by,
    };
  }

  /** Newest revision of an inode on a chain, tombstones included. */
  private latestInodeRevAt(chain: BranchSlice[], ino: number): InodeRow | null {
    for (const s of chain) {
      const row = this.sql.first<InodeRow>(
        "SELECT * FROM inode_revs WHERE branch_id = ? AND ino = ? AND seq <= ? ORDER BY seq DESC LIMIT 1",
        s.branchId,
        ino,
        s.maxSeq,
      );
      if (row) return row;
    }
    return null;
  }

  private xattrAt(chain: BranchSlice[], ino: number, name: string): string | null {
    for (const s of chain) {
      const row = this.sql.first<{ value: string | null; deleted: number }>(
        "SELECT value, deleted FROM xattrs WHERE branch_id = ? AND ino = ? AND name = ? AND seq <= ? ORDER BY seq DESC LIMIT 1",
        s.branchId,
        ino,
        name,
        s.maxSeq,
      );
      if (row) return row.deleted ? null : row.value;
    }
    return null;
  }

  /**
   * Derive each trash entry's state from the tree: an entry is in the trash when its
   * inode still exists but no live directory entry points at it. Used after a restore,
   * which can bring trashed items back or put restored ones back in the trash.
   */
  private reconcileTrash(branchId: number, ts: number): void {
    const chain = this.branchChain(this.getBranchById(branchId));
    const branchIds = chain.map((c) => c.branchId);
    const entries = this.sql.all<{ id: string; child_ino: number; restored_at: number | null }>(
      "SELECT id, child_ino, restored_at FROM trash_entries WHERE branch_id = ?",
      branchId,
    );
    for (const e of entries) {
      const inodeLive = this.readInodeAt(chain, e.child_ino) !== null;
      const inTrash = inodeLive && !this.isLinked(chain, branchIds, e.child_ino);
      if (inTrash && e.restored_at !== null) {
        this.sql.run("UPDATE trash_entries SET restored_at = NULL WHERE id = ?", e.id);
      } else if (!inTrash && e.restored_at === null) {
        this.sql.run("UPDATE trash_entries SET restored_at = ? WHERE id = ?", ts, e.id);
      }
    }
  }

  /** True if some live directory entry (in a live parent) points at `ino` on this chain. */
  private isLinked(chain: BranchSlice[], branchIds: number[], ino: number): boolean {
    for (const ids of batches(branchIds, SQL_MAX_PARAMS - 1)) {
      const candidates = this.sql.all<{ parent_ino: number; name: string }>(
        `SELECT DISTINCT parent_ino, name FROM dentry_revs
         WHERE child_ino = ? AND branch_id IN (${ids.map(() => "?").join(", ")})`,
        ino,
        ...ids,
      );
      for (const c of candidates) {
        if (this.readDentryAt(chain, c.parent_ino, c.name) === ino && this.readInodeAt(chain, c.parent_ino) !== null) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Every path visible at the end of `chain`, mapped to its inode. Used by diff, merge
   * and statfs.
   *
   * Reads the newest dentry and inode revision of each slice in a few queries, applies
   * the overlay rule reads use (the first slice that has a revision wins, tombstones
   * included), then builds the paths from the root without recursion. There is no depth
   * limit and no query per directory. The root itself is not in the map.
   */
  private snapshotTreeMap(chain: BranchSlice[]): Map<string, InodeRow> {
    const dentries = new Map<string, { parent: number; name: string; child: number | null }>();
    const inodes = new Map<number, InodeRow | null>();
    for (const s of chain) {
      const dRows = this.sql.all<DentryRow>(
        `SELECT d.parent_ino, d.name, d.child_ino, d.deleted
         FROM dentry_revs d
         JOIN (
           SELECT parent_ino, name, MAX(seq) AS max_seq
           FROM dentry_revs
           WHERE branch_id = ? AND seq <= ?
           GROUP BY parent_ino, name
         ) latest ON latest.parent_ino = d.parent_ino AND latest.name = d.name AND latest.max_seq = d.seq
         WHERE d.branch_id = ?`,
        s.branchId,
        s.maxSeq,
        s.branchId,
      );
      for (const r of dRows) {
        const key = `${r.parent_ino}/${r.name}`;
        if (dentries.has(key)) continue;
        dentries.set(key, { parent: r.parent_ino, name: r.name, child: r.deleted ? null : r.child_ino });
      }
      const iRows = this.sql.all<InodeRow>(
        `SELECT r.*
         FROM inode_revs r
         JOIN (
           SELECT ino, MAX(seq) AS max_seq
           FROM inode_revs
           WHERE branch_id = ? AND seq <= ?
           GROUP BY ino
         ) latest ON latest.ino = r.ino AND latest.max_seq = r.seq
         WHERE r.branch_id = ?`,
        s.branchId,
        s.maxSeq,
        s.branchId,
      );
      for (const r of iRows) {
        if (inodes.has(r.ino)) continue;
        inodes.set(r.ino, r.deleted ? null : r);
      }
    }

    const children = new Map<number, { name: string; ino: number }[]>();
    for (const d of dentries.values()) {
      if (d.child === null) continue;
      let list = children.get(d.parent);
      if (!list) children.set(d.parent, (list = []));
      list.push({ name: d.name, ino: d.child });
    }

    const map = new Map<string, InodeRow>();
    const expanded = new Set<number>([ROOT_INO]);
    const pending: { path: string; ino: number }[] = [{ path: "/", ino: ROOT_INO }];
    while (pending.length > 0) {
      const dir = pending.pop()!;
      for (const { name, ino } of children.get(dir.ino) ?? []) {
        const inode = inodes.get(ino);
        if (!inode) continue;
        const path = joinPath(dir.path, name);
        map.set(path, inode);
        if (isDir(inode.mode) && !expanded.has(ino)) {
          expanded.add(ino);
          pending.push({ path, ino });
        }
      }
    }
    return map;
  }

  private resolveRefChain(ref: string): BranchSlice[] {
    if (ref.startsWith("snap:")) {
      const snapName = ref.slice(5);
      const snap = this.sql.first<{ branch_id: number; seq: number }>(
        "SELECT branch_id, seq FROM snapshots WHERE name = ?",
        snapName,
      );
      if (!snap) throw new PosixError("ENOENT", `snapshot '${snapName}' not found`);
      return this.branchChain(this.getBranchById(snap.branch_id), snap.seq);
    }
    const snap = this.sql.first<{ branch_id: number; seq: number }>(
      "SELECT branch_id, seq FROM snapshots WHERE name = ?",
      ref,
    );
    const branch = this.sql.first<BranchRow>("SELECT * FROM branches WHERE name = ?", ref);
    if (branch) return this.branchChain(branch);
    if (snap) return this.branchChain(this.getBranchById(snap.branch_id), snap.seq);
    throw new PosixError("ENOENT", `ref '${ref}' not found`);
  }

  /** The branch a ref (a branch, a snapshot, or `snap:<name>`) reads, resolved as resolveRefChain does. */
  private refBranchName(ref: string): string {
    const snapName = ref.startsWith("snap:") ? ref.slice(5) : ref;
    if (!ref.startsWith("snap:") && this.sql.first<BranchRow>("SELECT * FROM branches WHERE name = ?", ref)) return ref;
    const snap = this.sql.first<{ branch_id: number }>("SELECT branch_id FROM snapshots WHERE name = ?", snapName);
    if (!snap) throw new PosixError("ENOENT", `ref '${ref}' not found`);
    return this.getBranchById(snap.branch_id).name;
  }

  /**
   * Files that differ between two refs. The actor needs read access to both refs' branches,
   * and an actor jailed to path prefixes sees only entries inside them.
   */
  diff(fromRef: string, toRef: string, opts?: { actor?: ActorContext }): DiffEntry[] {
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    for (const ref of [fromRef, toRef]) assertAccess(actor, "read", { branch: this.refBranchName(ref), syscall: "diff" });
    const baseMap = this.snapshotTreeMap(this.resolveRefChain(fromRef));
    const tgtMap = this.snapshotTreeMap(this.resolveRefChain(toRef));
    const allPaths = new Set([...baseMap.keys(), ...tgtMap.keys()].filter((p) => pathAllowed(actor, p)));
    const entries: DiffEntry[] = [];

    for (const path of [...allPaths].sort()) {
      const b = baseMap.get(path);
      const t = tgtMap.get(path);
      if (!b && t) {
        if (!isDir(t.mode)) {
          entries.push({ path, kind: "added", baseHash: null, targetHash: t.content_hash, baseSize: null, targetSize: t.size });
        }
      } else if (b && !t) {
        if (!isDir(b.mode)) {
          entries.push({ path, kind: "deleted", baseHash: b.content_hash, targetHash: null, baseSize: b.size, targetSize: null });
        }
      } else if (b && t) {
        const bType = fileTypeOf(b.mode);
        const tType = fileTypeOf(t.mode);
        if (bType !== tType) {
          entries.push({ path, kind: "type_changed", baseHash: b.content_hash, targetHash: t.content_hash, baseSize: b.size, targetSize: t.size });
        } else if (bType === "file" && b.content_hash !== t.content_hash) {
          entries.push({ path, kind: "modified", baseHash: b.content_hash, targetHash: t.content_hash, baseSize: b.size, targetSize: t.size });
        } else if (bType === "symlink" && b.symlink_tgt !== t.symlink_tgt) {
          entries.push({ path, kind: "modified", baseHash: b.symlink_tgt, targetHash: t.symlink_tgt, baseSize: b.size, targetSize: t.size });
        }
      }
    }
    return entries;
  }

  /**
   * Three-way path-level merge from `sourceBranch` into `targetBranch`.
   * Reports structured conflicts instead of guessing unless `strategy` is specified.
   *
   * - One transaction: the plan is made and applied against the target as it is at that
   *   moment, so a write that lands on the target meanwhile is either merged against or
   *   waits; a failure part-way leaves the target untouched.
   * - A file's extended attributes and permission bits are part of what is compared and
   *   carried over, not only its bytes.
   * - The base is the fork point the first time. After that it is the source as of the last
   *   merge between the two branches (in either direction), so a change merged once is not
   *   reported as a conflict on the next merge.
   * - Removing a directory in which the target added files is a conflict, not a silent
   *   recursive delete.
   * - Content is shared, not copied: the target's new revisions point at the same inline
   *   bytes or stored chunks as the source.
   */
  async merge(
    sourceBranch: string,
    targetBranch: string,
    opts?: { strategy?: "abort" | "ours" | "theirs"; actor?: ActorContext },
  ): Promise<MergeResult> {
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    assertAccess(actor, "read", { branch: sourceBranch, syscall: "merge" });
    assertAccess(actor, "write", { branch: targetBranch, syscall: "merge" });
    const strategy = opts?.strategy ?? "abort";
    if (this.getBranch(sourceBranch).id === this.getBranch(targetBranch).id) {
      throw new PosixError("EINVAL", "cannot merge a branch into itself", { syscall: "merge" });
    }
    const treeBefore = this.searchIndex ? this.snapshotTreeMap(this.branchChain(this.getBranch(targetBranch))) : null;

    let lastSeq = 0;
    const result = this.sql.transaction((): MergeResult => {
      const src = this.getBranch(sourceBranch);
      const tgt = this.getBranch(targetBranch);
      const srcChain = this.branchChain(src);
      const tgtChain = this.branchChain(tgt);
      const baseChain = this.mergeBaseChain(src, tgt, srcChain, tgtChain);

      const side = (chain: BranchSlice[] | null) => {
        const tree = chain ? this.snapshotTreeMap(chain) : new Map<string, InodeRow>();
        const xattrs = chain ? this.xattrMapAt(chain) : new Map<number, Map<string, string>>();
        return { tree, xattrs };
      };
      const base = side(baseChain);
      const source = side(srcChain);
      const target = side(tgtChain);
      const sig = (s: ReturnType<typeof side>, path: string): string | null => {
        const r = s.tree.get(path);
        if (!r) return null;
        const kind = isDir(r.mode) ? "dir" : isSymlink(r.mode) ? `lnk:${r.symlink_tgt}` : `file:${r.content_hash}`;
        const attrs = [...(s.xattrs.get(r.ino) ?? new Map<string, string>()).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `${kind}|${(r.mode & 0o7777).toString(8)}|${JSON.stringify(attrs)}`;
      };

      const conflicts: MergeConflict[] = [];
      const take = new Set<string>(); // paths whose source state the target takes
      const allPaths = new Set([...base.tree.keys(), ...source.tree.keys(), ...target.tree.keys()]);
      const sorted = [...allPaths].sort();
      for (const path of sorted) {
        const bSig = sig(base, path);
        const sSig = sig(source, path);
        const tSig = sig(target, path);
        if (sSig === bSig || sSig === tSig) continue;
        if (tSig === bSig) take.add(path);
        else if (strategy === "theirs") take.add(path);
        else if (strategy === "abort") conflicts.push(this.mergeConflict(path, base.tree, source.tree, target.tree));
      }

      // A directory the target loses must not take along anything the target still keeps.
      const losesDir = (path: string) => {
        const t = target.tree.get(path);
        const s = source.tree.get(path);
        return !!t && isDir(t.mode) && (!s || !isDir(s.mode));
      };
      for (const path of [...take]) {
        if (!losesDir(path)) continue;
        const kept = sorted.filter((p) => p.startsWith(`${path}/`) && target.tree.has(p) && !take.has(p));
        if (kept.length === 0) continue;
        if (strategy === "theirs") {
          for (const p of kept) take.add(p);
        } else if (strategy === "ours") {
          take.delete(path);
          for (const p of sorted) if (p.startsWith(`${path}/`)) take.delete(p);
        } else {
          take.delete(path);
          conflicts.push(this.mergeConflict(path, base.tree, source.tree, target.tree));
        }
      }
      if (conflicts.length > 0) {
        conflicts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        return { ok: false, source: sourceBranch, target: targetBranch, applied: 0, conflicts };
      }

      const paths = [...take];
      for (const path of paths) {
        assertAccess(actor, "write", { path, branch: targetBranch, syscall: "merge" });
        this.checkWriteLock(tgt.id, path, actor);
      }
      // Removals deepest first, so a directory is empty when it goes; then additions and
      // updates shallowest first, so a parent exists before its children.
      const removals = paths.filter((p) => !source.tree.has(p)).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
      const updates = paths.filter((p) => source.tree.has(p)).sort();
      for (const path of removals) lastSeq = this.mergeRemove(tgt.id, path, actor);
      for (const path of updates) {
        const s = source.tree.get(path)!;
        lastSeq = this.mergePut(tgt.id, path, s, source.xattrs.get(s.ino) ?? new Map(), actor);
      }

      const ts = this.now();
      this.sql.run(
        `INSERT INTO merges (source_branch_id, target_branch_id, source_seq, target_seq, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        src.id,
        tgt.id,
        src.head_seq,
        lastSeq || tgt.head_seq,
        ts,
        actor.agent,
      );
      this.audit(actor, targetBranch, "merge", "/", `from ${sourceBranch} (${paths.length} changes)`);
      return { ok: true, source: sourceBranch, target: targetBranch, applied: paths.length, conflicts: [] };
    });

    if (result.ok) {
      this.emitWatch(lastSeq || (this.headSeqOf(targetBranch) ?? 0), targetBranch, "MERGE", "/", actor, sourceBranch);
      if (treeBefore && result.applied > 0) {
        void this.queueIndex((index) =>
          this.reindexChanged(index, targetBranch, treeBefore, this.snapshotTreeMap(this.branchChain(this.getBranch(targetBranch)))),
        );
        await this.flushSearchIndex();
      }
    }
    return result;
  }

  /**
   * Where a merge from `src` into `tgt` compares from: the source as of the newest merge
   * between the two (whichever way it went), else their fork point, else nothing.
   */
  private mergeBaseChain(src: BranchRow, tgt: BranchRow, srcChain: BranchSlice[], tgtChain: BranchSlice[]): BranchSlice[] | null {
    const last = this.sql.first<{ source_branch_id: number; source_seq: number }>(
      `SELECT source_branch_id, source_seq FROM merges
       WHERE (source_branch_id = ? AND target_branch_id = ?) OR (source_branch_id = ? AND target_branch_id = ?)
       ORDER BY id DESC LIMIT 1`,
      src.id,
      tgt.id,
      tgt.id,
      src.id,
    );
    if (last) return this.branchChain(last.source_branch_id === src.id ? src : tgt, last.source_seq);
    const tgtSeqs = new Map(tgtChain.map((s) => [s.branchId, s.maxSeq]));
    for (const s of srcChain) {
      const tgtSeq = tgtSeqs.get(s.branchId);
      if (tgtSeq !== undefined) return this.branchChain(this.getBranchById(s.branchId), Math.min(s.maxSeq, tgtSeq));
    }
    return null;
  }

  private mergeConflict(
    path: string,
    base: Map<string, InodeRow>,
    source: Map<string, InodeRow>,
    target: Map<string, InodeRow>,
  ): MergeConflict {
    return {
      path,
      baseHash: base.get(path)?.content_hash ?? null,
      sourceHash: source.get(path)?.content_hash ?? null,
      targetHash: target.get(path)?.content_hash ?? null,
    };
  }

  /** Every live extended attribute on a chain, by inode. */
  private xattrMapAt(chain: BranchSlice[]): Map<number, Map<string, string>> {
    const seen = new Set<string>();
    const out = new Map<number, Map<string, string>>();
    for (const s of chain) {
      const rows = this.sql.all<{ ino: number; name: string; value: string | null; deleted: number }>(
        `SELECT x.ino, x.name, x.value, x.deleted
         FROM xattrs x
         JOIN (
           SELECT ino, name, MAX(seq) AS max_seq
           FROM xattrs
           WHERE branch_id = ? AND seq <= ?
           GROUP BY ino, name
         ) latest ON latest.ino = x.ino AND latest.name = x.name AND latest.max_seq = x.seq
         WHERE x.branch_id = ?`,
        s.branchId,
        s.maxSeq,
        s.branchId,
      );
      for (const r of rows) {
        const key = `${r.ino}\0${r.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (r.deleted || r.value === null) continue;
        let attrs = out.get(r.ino);
        if (!attrs) out.set(r.ino, (attrs = new Map()));
        attrs.set(r.name, r.value);
      }
    }
    return out;
  }

  /** Inside a merge: unlink `path` on the target. Returns the seq it committed at. */
  private mergeRemove(branchId: number, path: string, actor: ActorContext): number {
    const chain = this.branchChain(this.getBranchById(branchId));
    const target = this.resolveAt(chain, path, { followLastSymlink: false, syscall: "merge" });
    const seq = this.nextSeq();
    const ts = this.now();
    this.writeDentryRev(branchId, target.parentIno, target.name, seq, null, 1);
    const links = isDir(target.inode.mode) ? 0 : Math.max(0, target.inode.nlink - 1);
    this.writeInodeRev(branchId, seq, {
      ...target.inode,
      nlink: links,
      deleted: links === 0 ? 1 : 0,
      ctime_ms: ts,
      version: target.inode.version + 1,
    });
    this.touchDirInTx(branchId, chain, target.parentIno, seq, ts);
    this.bumpHeadSeq(branchId, seq);
    return seq;
  }

  /**
   * Inside a merge: make `path` on the target what `from` is on the source, sharing its
   * content, with exactly the extended attributes in `attrs`. Returns the seq it committed at.
   */
  private mergePut(branchId: number, path: string, from: InodeRow, attrs: Map<string, string>, actor: ActorContext): number {
    this.ensureParentsInTx(branchId, dirname(path), actor);
    const chain = this.branchChain(this.getBranchById(branchId));
    const parent = this.resolveAt(chain, dirname(path), { followLastSymlink: true, syscall: "merge" });
    const name = basename(path);
    const existingIno = this.readDentryAt(chain, parent.ino, name);
    const existing = existingIno === null ? null : this.readInodeAt(chain, existingIno);
    const seq = this.nextSeq();
    const ts = this.now();
    const content = {
      mode: from.mode,
      size: from.size,
      content_hash: from.content_hash,
      storage: from.storage,
      inline_data: from.inline_data,
      symlink_tgt: from.symlink_tgt,
      chunk_count: from.chunk_count,
      atime_ms: from.atime_ms,
      mtime_ms: from.mtime_ms,
      ctime_ms: ts,
    };

    let ino: number;
    let currentAttrs = new Map<string, string>();
    if (existing && existingIno !== null && fileTypeOf(existing.mode) === fileTypeOf(from.mode)) {
      ino = existingIno;
      this.writeInodeRev(branchId, seq, { ...existing, ...content, version: existing.version + 1 });
      currentAttrs = this.xattrMapAt(chain).get(ino) ?? currentAttrs;
    } else {
      if (existing && existingIno !== null) {
        // Replaced by a different kind of node (a file where a directory was, or the reverse).
        this.writeInodeRev(branchId, seq, { ...existing, nlink: 0, deleted: 1, ctime_ms: ts, version: existing.version + 1 });
      }
      ino = this.nextIno();
      this.writeInodeRev(branchId, seq, {
        ...content,
        ino,
        deleted: 0,
        uid: from.uid,
        gid: from.gid,
        nlink: isDir(from.mode) ? 2 : 1,
        version: 1,
      });
      this.writeDentryRev(branchId, parent.ino, name, seq, ino, 0);
      this.touchDirInTx(branchId, chain, parent.ino, seq, ts);
    }
    for (const [attr, value] of attrs) {
      if (currentAttrs.get(attr) === value) continue;
      this.sql.run(
        "INSERT INTO xattrs (branch_id, ino, name, seq, value, deleted) VALUES (?, ?, ?, ?, ?, 0)",
        branchId,
        ino,
        attr,
        seq,
        value,
      );
    }
    for (const attr of currentAttrs.keys()) {
      if (attrs.has(attr)) continue;
      this.sql.run(
        "INSERT INTO xattrs (branch_id, ino, name, seq, value, deleted) VALUES (?, ?, ?, ?, NULL, 1)",
        branchId,
        ino,
        attr,
        seq,
      );
    }
    this.bumpHeadSeq(branchId, seq);
    return seq;
  }

  /** Record that a directory's entries changed at `seq`. */
  private touchDirInTx(branchId: number, chain: BranchSlice[], dirIno: number, seq: number, ts: number): void {
    const dir = this.readInodeAt(chain, dirIno);
    if (!dir) return;
    this.writeInodeRev(branchId, seq, { ...dir, mtime_ms: ts, ctime_ms: ts, version: dir.version + 1 });
  }

  /* ==================== Advisory Locks (flock), Audit, Stats & Deferred GC ==================== */

  flock(
    rawPath: string,
    mode: "shared" | "exclusive",
    opts?: { branch?: string; ttlMs?: number; actor?: ActorContext },
  ): LockInfo {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "flock" });
    const ttl = Math.max(500, Math.min(opts?.ttlMs ?? this.config.defaultLockTtlMs, this.config.maxLockTtlMs));

    return this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      const ts = this.now();
      this.sql.run("DELETE FROM locks WHERE expires_at <= ?", ts);
      const active = this.sql.all<{ holder: string; mode: string }>(
        "SELECT holder, mode FROM locks WHERE branch_id = ? AND path = ? AND holder != ?",
        branch.id,
        norm,
        actor.agent,
      );
      if (mode === "exclusive" && active.length > 0) {
        throw new PosixError("EAGAIN", `exclusive lock blocked by '${active[0]!.holder}'`, { path: norm, syscall: "flock" });
      }
      if (mode === "shared" && active.some((l) => l.mode === "exclusive")) {
        throw new PosixError("EAGAIN", "shared lock blocked by exclusive lock", { path: norm, syscall: "flock" });
      }
      const expiresAt = ts + ttl;
      this.sql.run(
        "INSERT OR REPLACE INTO locks (branch_id, path, holder, mode, expires_at) VALUES (?, ?, ?, ?, ?)",
        branch.id,
        norm,
        actor.agent,
        mode,
        expiresAt,
      );
      return { path: norm, branch: branchName, mode, holder: actor.agent, expiresAtMs: expiresAt };
    });
  }

  funlock(rawPath: string, opts?: { branch?: string; actor?: ActorContext }): void {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    const branch = this.getBranch(branchName);
    this.sql.run("DELETE FROM locks WHERE branch_id = ? AND path = ? AND holder = ?", branch.id, norm, actor.agent);
  }

  /** The audit log of every agent's writes; admin only. */
  auditLog(opts?: { limit?: number; agent?: string; branch?: string; actor?: ActorContext }): AuditEvent[] {
    assertAccess(opts?.actor ?? DEFAULT_ACTOR, "admin", { syscall: "audit" });
    const limit = clampLimit(opts?.limit, 100, 1000);
    const conds: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.agent) {
      conds.push("agent = ?");
      params.push(opts.agent);
    }
    if (opts?.branch) {
      conds.push("branch = ?");
      params.push(opts.branch);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    params.push(limit);
    const rows = this.sql.all<{
      id: number;
      ts_ms: number;
      agent: string;
      branch: string;
      op: string;
      path: string;
      detail: string | null;
    }>(`SELECT * FROM audit_log ${where} ORDER BY id DESC LIMIT ?`, ...params);
    return rows.map((r) => ({
      id: r.id,
      tsMs: r.ts_ms,
      agent: r.agent,
      branch: r.branch,
      op: r.op,
      path: r.path,
      detail: r.detail,
    }));
  }

  /** Storage & deduplication telemetry (Linux `statfs` + CAS efficiency). */
  /** Storage telemetry for the whole workspace; admin only, since it counts every file. */
  statfs(branchName = this.config.defaultBranch, opts?: { actor?: ActorContext }): StatFs {
    assertAccess(opts?.actor ?? DEFAULT_ACTOR, "admin", { branch: branchName, syscall: "statfs" });
    const branch = this.getBranch(branchName);
    const chain = this.branchChain(branch);
    const tree = this.snapshotTreeMap(chain);

    let files = 0;
    let directories = 1; // include root
    let symlinks = 0;
    let logicalBytes = 0;
    let inlineBytes = 0;

    for (const inode of tree.values()) {
      if (isDir(inode.mode)) directories++;
      else if (isSymlink(inode.mode)) symlinks++;
      else {
        files++;
        logicalBytes += inode.size;
        if (inode.storage === "inline") inlineBytes += inode.size;
      }
    }

    const allBranches = this.sql.all<BranchRow>("SELECT * FROM branches");
    let totalLogicalAllBranches = 0;
    for (const b of allBranches) {
      const m = this.snapshotTreeMap(this.branchChain(b));
      for (const inode of m.values()) {
        if (isFile(inode.mode)) totalLogicalAllBranches += inode.size;
      }
    }

    const blobAgg = this.sql.first<{ cnt: number; total: number | null }>(
      "SELECT COUNT(*) AS cnt, SUM(size) AS total FROM blobs",
    );
    const snapAgg = this.sql.first<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM snapshots");
    const uniqueBlobs = blobAgg?.cnt ?? 0;
    const physicalCasBytes = blobAgg?.total ?? 0;

    // Count distinct inline payloads currently live across all branches (approximate physical inline storage)
    const inlineRows = this.sql.all<{ content_hash: string | null; size: number }>(
      "SELECT DISTINCT content_hash, size FROM inode_revs WHERE storage = 'inline' AND deleted = 0",
    );
    const physicalInline = inlineRows.reduce((acc, r) => acc + r.size, 0);
    const totalPhysical = physicalCasBytes + physicalInline;
    const dedupSavingsBytes = Math.max(0, totalLogicalAllBranches - totalPhysical);
    const dedupSavingsPct =
      totalLogicalAllBranches > 0 ? Number(((dedupSavingsBytes / totalLogicalAllBranches) * 100).toFixed(2)) : 0;

    return {
      workspace: this.workspaceId,
      branch: branchName,
      branches: allBranches.length,
      snapshots: snapAgg?.cnt ?? 0,
      files,
      directories,
      symlinks,
      logicalBytes,
      inlineBytes,
      physicalCasBytes,
      uniqueBlobs,
      totalLogicalAllBranches,
      dedupSavingsBytes,
      dedupSavingsPct,
      headSeq: branch.head_seq,
    };
  }

  /**
   * Content hashes of every regular file that is visible from a branch head, a named
   * snapshot, or an active trash entry.
   *
   * Marks straight from `inode_revs` instead of walking the directory tree: for each
   * slice of each branch chain it takes the newest revision of every inode, and the
   * first slice that has a revision for an inode wins (the same overlay rule reads
   * use). There is no depth limit, and no query per directory.
   *
   * An inode counts as live while its newest visible revision is not deleted. That is
   * slightly conservative (an inode that lost its last name without being marked
   * deleted stays live) and never drops a file that can still be read, including
   * trashed files, whose inodes stay undeleted until the trash entry is purged.
   */
  private liveContentHashes(): Set<string> {
    const sliceCache = new Map<string, InodeMarkRow[]>();
    const latestInSlice = (s: BranchSlice): InodeMarkRow[] => {
      const key = `${s.branchId}@${s.maxSeq}`;
      let rows = sliceCache.get(key);
      if (!rows) {
        rows = this.sql.all<InodeMarkRow>(
          `SELECT r.ino, r.deleted, r.storage, r.content_hash
           FROM inode_revs r
           JOIN (
             SELECT ino, MAX(seq) AS max_seq
             FROM inode_revs
             WHERE branch_id = ? AND seq <= ?
             GROUP BY ino
           ) latest ON latest.ino = r.ino AND latest.max_seq = r.seq
           WHERE r.branch_id = ?`,
          s.branchId,
          s.maxSeq,
          s.branchId,
        );
        sliceCache.set(key, rows);
      }
      return rows;
    };

    const live = new Set<string>();
    const markChain = (chain: BranchSlice[]) => {
      const seen = new Set<number>();
      for (const slice of chain) {
        for (const row of latestInSlice(slice)) {
          if (seen.has(row.ino)) continue;
          seen.add(row.ino);
          if (!row.deleted && row.storage === "cas" && row.content_hash) live.add(row.content_hash);
        }
      }
    };

    for (const b of this.sql.all<BranchRow>("SELECT * FROM branches")) {
      markChain(this.branchChain(b));
    }
    for (const snap of this.sql.all<{ branch_id: number; seq: number }>("SELECT branch_id, seq FROM snapshots")) {
      markChain(this.branchChain(this.getBranchById(snap.branch_id), snap.seq));
    }
    return live;
  }

  /** Claim chunk hashes for a write in progress; returns the release function. */
  private claimChunks(hashes: readonly string[]): () => void {
    const unique = [...new Set(hashes)];
    for (const h of unique) this.chunkClaims.set(h, (this.chunkClaims.get(h) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const h of unique) {
        const n = (this.chunkClaims.get(h) ?? 1) - 1;
        if (n <= 0) this.chunkClaims.delete(h);
        else this.chunkClaims.set(h, n);
      }
    };
  }

  /** Wait for any object delete gc already started for these chunks, so a re-upload lands after it. */
  private async awaitPendingChunkDeletes(hashes: readonly string[]): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const h of new Set(hashes)) {
      const p = this.pendingChunkDeletes.get(h);
      if (p) waits.push(p.catch(() => {}));
    }
    if (waits.length > 0) await Promise.all(waits);
  }

  /**
   * Deferred mark-and-sweep garbage collector.
   * Marks all R2 CAS blobs reachable from every live branch head and every named snapshot,
   * and only sweeps unreferenced blobs older than `gracePeriodMs` (protecting in-flight uploads).
   */
  async gc(opts?: { gracePeriodMs?: number; actor?: ActorContext }): Promise<GcReport> {
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    assertAccess(actor, "admin", { syscall: "gc" });
    const graceMs = opts?.gracePeriodMs ?? this.config.defaultGcGraceMs;
    const cutoff = this.now() - graceMs;

    // Mark and unregister in one synchronous transaction: no write can commit between
    // deciding a chunk is garbage and removing its registry row, and rows go before
    // objects ("unreference before delete", docs/ENGINEERING.md).
    const plan = this.sql.transaction(() => {
      const liveContentHashes = this.liveContentHashes();
      const liveChunks = new Set<string>();
      for (const batch of batches([...liveContentHashes], SQL_MAX_PARAMS)) {
        const rows = this.sql.all<{ chunk_hash: string }>(
          `SELECT DISTINCT chunk_hash FROM file_manifests WHERE content_hash IN (${batch.map(() => "?").join(", ")})`,
          ...batch,
        );
        for (const r of rows) liveChunks.add(r.chunk_hash);
      }

      const allBlobs = this.sql.all<BlobRow>("SELECT hash, size, r2_key, created_at FROM blobs");
      const doomed: BlobRow[] = [];
      let releasedSharedBlobs = 0;
      let skippedGraceBlobs = 0;
      for (const b of allBlobs) {
        if (liveChunks.has(b.hash)) continue;
        if (this.chunkClaims.has(b.hash) || this.pendingChunkDeletes.has(b.hash)) continue;
        if (b.created_at > cutoff) {
          skippedGraceBlobs++;
          continue;
        }
        this.sql.run("DELETE FROM blobs WHERE hash = ?", b.hash);
        // A shared (tenant-wide) object may be used by other workspaces: unregister it
        // here and leave the object alone. Only objects this workspace owns are deleted.
        if (this.ownsBlobKey(b.r2_key)) doomed.push(b);
        else releasedSharedBlobs++;
      }

      // Manifests of content nothing references any more.
      const manifestHashes = this.sql.all<{ content_hash: string }>("SELECT DISTINCT content_hash FROM file_manifests");
      for (const m of manifestHashes) {
        if (!liveContentHashes.has(m.content_hash)) {
          this.sql.run("DELETE FROM file_manifests WHERE content_hash = ?", m.content_hash);
        }
      }
      return { scanned: allBlobs.length, liveChunks: liveChunks.size, doomed, skippedGraceBlobs, releasedSharedBlobs };
    });

    // Register every delete before the first await, so a write that wants one of these
    // chunks waits for its delete and then uploads it again.
    const deletes = plan.doomed.map((b) => {
      this.cache.delete(b.hash);
      const p = this.blobs.delete(b.r2_key).then(
        () => {
          this.pendingChunkDeletes.delete(b.hash);
        },
        (err: unknown) => {
          this.pendingChunkDeletes.delete(b.hash);
          // Put the row back so the next gc retries; the object may still exist.
          this.sql.run(
            "INSERT OR IGNORE INTO blobs (hash, size, r2_key, created_at) VALUES (?, ?, ?, ?)",
            b.hash,
            b.size,
            b.r2_key,
            b.created_at,
          );
          throw err;
        },
      );
      this.pendingChunkDeletes.set(b.hash, p);
      return { b, p };
    });

    const results = await Promise.allSettled(deletes.map((d) => d.p));
    let deletedBlobs = 0;
    let reclaimedBytes = 0;
    let firstError: unknown = null;
    results.forEach((r, i) => {
      if (r.status === "fulfilled") {
        deletedBlobs++;
        reclaimedBytes += deletes[i]!.b.size;
      } else if (firstError === null) {
        firstError = r.reason;
      }
    });

    this.audit(
      actor,
      this.config.defaultBranch,
      "gc",
      "/",
      `deleted=${deletedBlobs} reclaimed=${reclaimedBytes}B${firstError ? ` failed=${results.length - deletedBlobs}` : ""}`,
    );
    if (firstError) throw firstError;
    return {
      scannedBlobs: plan.scanned,
      liveBlobs: plan.liveChunks,
      deletedBlobs,
      reclaimedBytes,
      skippedGraceBlobs: plan.skippedGraceBlobs,
      releasedSharedBlobs: plan.releasedSharedBlobs,
    };
  }

  /** Expose hot LRU stats for diagnostics and benchmarks. */
  cacheStats(): { hits: number; misses: number } {
    return { hits: this.cache.hits, misses: this.cache.misses };
  }

  /* ==================== Complete Linux Power Tools: cat, head, tail, wc, touch, line edits, copyLines, occurrences, replaceInFiles, diffFiles, du, batch I/O, 4-layer parallel search ==================== */

  /** Linux `touch`: update mtime/atime on existing file, or create an empty file if missing. */
  async touch(rawPath: string, opts?: WriteOptions): Promise<Stat> {
    const branch = opts?.branch ?? this.config.defaultBranch;
    const norm = normalizePath(rawPath);
    try {
      const ts = this.now();
      return this.utimes(norm, ts, ts, { branch, actor: opts?.actor });
    } catch (e) {
      if (e instanceof PosixError && e.code === "ENOENT") {
        return this.writeFile(norm, new Uint8Array(0), { ...opts, branch, createParents: opts?.createParents ?? true });
      }
      throw e;
    }
  }

  /** Linux `cat` / `nl` / `sed -n X,Yp`: read full text or an exact 1-indexed line range with optional line numbers. */
  async cat(
    rawPath: string,
    opts?: ReadOptions & { startLine?: number; endLine?: number; numberLines?: boolean },
  ): Promise<CatResult> {
    const branch = opts?.branch ?? this.config.defaultBranch;
    const norm = normalizePath(rawPath);
    const text = await this.readText(norm, { branch, actor: opts?.actor });
    const { lines: allLines, finalNewline } = splitLines(text);
    const totalLines = allLines.length;
    const start = Math.max(1, opts?.startLine ?? 1);
    const end = Math.min(totalLines, opts?.endLine ?? totalLines);
    const slice = totalLines === 0 || start > totalLines ? [] : allLines.slice(start - 1, end);
    const content = sliceContent(slice, start, opts?.numberLines, finalNewline && end === totalLines);
    return {
      path: norm,
      branch,
      startLine: start,
      endLine: Math.max(start - 1, end),
      totalLines,
      hasMore: end < totalLines,
      content,
    };
  }

  /** Linux `head -n`: read the first N lines of a file. */
  async head(rawPath: string, lines = 20, opts?: ReadOptions & { numberLines?: boolean }): Promise<CatResult> {
    return this.cat(rawPath, { ...opts, startLine: 1, endLine: Math.max(1, lines) });
  }

  /** Linux `tail -n`: read the last N lines of a file. */
  async tail(rawPath: string, lines = 20, opts?: ReadOptions & { numberLines?: boolean }): Promise<CatResult> {
    const branch = opts?.branch ?? this.config.defaultBranch;
    const norm = normalizePath(rawPath);
    const text = await this.readText(norm, { branch, actor: opts?.actor });
    const { lines: allLines, finalNewline } = splitLines(text);
    const totalLines = allLines.length;
    const count = Math.max(1, lines);
    const start = Math.max(1, totalLines - count + 1);
    const slice = allLines.slice(start - 1);
    const content = sliceContent(slice, start, opts?.numberLines, finalNewline);
    return { path: norm, branch, startLine: start, endLine: totalLines, totalLines, hasMore: false, content };
  }

  /** Linux `wc`: line, word, byte, and character counts. */
  async wc(rawPath: string, opts?: ReadOptions): Promise<WcResult> {
    const branch = opts?.branch ?? this.config.defaultBranch;
    const norm = normalizePath(rawPath);
    const bytes = await this.readFile(norm, { branch, actor: opts?.actor });
    const text = UTF8_DEC.decode(bytes);
    const words = text.trim() === "" ? 0 : text.trim().split(/\s+/).length;
    return {
      path: norm,
      lines: countLines(text),
      newlines: countNewlines(text),
      words,
      bytes: bytes.byteLength,
      chars: [...text].length,
    };
  }

  /**
   * Replace exact 1-indexed line range `[startLine, endLine]` with `replacement` atomically.
   * An empty range (`endLine = startLine - 1`, or `startLine` one past the last line) inserts.
   */
  async editLines(
    rawPath: string,
    opts: WriteOptions & { startLine: number; endLine: number; replacement: string },
  ): Promise<{ stat: Stat; oldLineCount: number; newLineCount: number }> {
    return this.replaceLines(rawPath, opts, "gap", "editLines");
  }

  private async replaceLines(
    rawPath: string,
    opts: WriteOptions & { startLine: number; endLine: number; replacement: string },
    mode: LineRangeMode,
    syscall: string,
  ): Promise<{ stat: Stat; oldLineCount: number; newLineCount: number }> {
    const branch = this.branchOf(opts);
    const norm = normalizePath(rawPath);
    const repLines = splitLines(opts.replacement).lines;
    let removed = 0;
    return this.once(
      opts,
      { name: "editLines", branch, path: norm, request: [opts.startLine, opts.endLine, opts.replacement, opts.expectedVersion] },
      (claim) =>
        this.updateFile(
          norm,
          syscall,
          opts,
          { retry: false, allowMissing: false },
          (bytes) => {
            const { lines, finalNewline } = splitLines(UTF8_DEC.decode(bytes!));
            const range = resolveLineRange(lines.length, opts.startLine, opts.endLine, mode, { path: norm, syscall });
            removed = range.count;
            lines.splice(range.start - 1, range.count, ...repLines);
            return joinLines(lines, finalNewline);
          },
          claim,
        ),
      (stat) => ({ stat, oldLineCount: removed, newLineCount: repLines.length }),
    );
  }

  /** Insert lines after `afterLine` (use `afterLine: 0` to prepend at the top of the file). */
  async insertLines(
    rawPath: string,
    opts: WriteOptions & { afterLine: number; content: string },
  ): Promise<{ stat: Stat; insertedLines: number }> {
    const branch = this.branchOf(opts);
    const norm = normalizePath(rawPath);
    // "x\n" is the one line "x"; "" still inserts one empty line, as before.
    const add = opts.content === "" ? [""] : splitLines(opts.content).lines;
    return this.once(
      opts,
      { name: "insertLines", branch, path: norm, request: [opts.afterLine, opts.content, opts.expectedVersion] },
      (claim) =>
        this.updateFile(
          norm,
          "insertLines",
          opts,
          { retry: false, allowMissing: false },
          (bytes) => {
            const text = UTF8_DEC.decode(bytes!);
            const { lines, finalNewline } = splitLines(text);
            const at = resolveInsertPoint(lines.length, opts.afterLine, { path: norm, syscall: "insertLines" });
            lines.splice(at, 0, ...add);
            return joinLines(lines, finalNewline);
          },
          claim,
        ),
      (stat) => ({ stat, insertedLines: add.length }),
    );
  }

  /** Delete exact 1-indexed lines `[startLine, endLine]` atomically. */
  async deleteLines(
    rawPath: string,
    opts: WriteOptions & { startLine: number; endLine: number },
  ): Promise<{ stat: Stat; deletedLines: number }> {
    const res = await this.replaceLines(rawPath, { ...opts, replacement: "" }, "lines", "deleteLines");
    return { stat: res.stat, deletedLines: res.oldLineCount };
  }

  /**
   * Copy lines `[startLine, endLine]` from `srcPath` into `dstPath`
   * (supports `mode: "overwrite" | "append" | "insert"` with `insertAfterLine`, even across branches!).
   */
  async copyLines(
    srcPath: string,
    dstPath: string,
    opts: WriteOptions & {
      startLine: number;
      endLine: number;
      sourceBranch?: string;
      targetBranch?: string;
      insertMode?: "overwrite" | "append" | "insert";
      insertAfterLine?: number;
    },
  ): Promise<{ stat: Stat; copiedLines: number; content: string }> {
    const srcBranch = opts.sourceBranch ?? opts.branch ?? this.config.defaultBranch;
    const dstBranch = opts.targetBranch ?? opts.branch ?? this.config.defaultBranch;
    const slice = await this.cat(srcPath, {
      branch: srcBranch,
      startLine: opts.startLine,
      endLine: opts.endLine,
      actor: opts.actor,
    });
    // Out-of-range lines fail here, before anything is written: they used to copy an empty
    // text, which in overwrite mode emptied the destination.
    resolveLineRange(slice.totalLines, opts.startLine, opts.endLine, "lines", { path: slice.path, syscall: "copyLines" });
    if (opts.insertMode === "insert" && opts.insertAfterLine !== undefined && !Number.isFinite(opts.insertAfterLine)) {
      resolveInsertPoint(0, opts.insertAfterLine, { path: normalizePath(dstPath), syscall: "copyLines" });
    }
    const copiedLines = countLines(slice.content);
    const mode = opts.insertMode ?? "overwrite";

    if (mode === "overwrite") {
      const stat = await this.writeFile(dstPath, slice.content, {
        ...opts,
        branch: dstBranch,
        createParents: opts.createParents ?? true,
      });
      return { stat, copiedLines, content: slice.content };
    }
    if (mode === "append") {
      let prefix = "";
      try {
        const cur = await this.readText(dstPath, { branch: dstBranch, actor: opts.actor });
        prefix = cur.length > 0 && !cur.endsWith("\n") ? "\n" : "";
      } catch {
        /* destination does not exist yet */
      }
      const stat = await this.appendFile(dstPath, prefix + slice.content, {
        ...opts,
        branch: dstBranch,
        createParents: opts.createParents ?? true,
      });
      return { stat, copiedLines, content: slice.content };
    }
    // insert mode
    const inserted = await this.insertLines(dstPath, {
      ...opts,
      branch: dstBranch,
      afterLine: opts.insertAfterLine ?? 0,
      content: slice.content,
    });
    return { stat: inserted.stat, copiedLines, content: slice.content };
  }

  /**
   * Rich occurrence search (`grep -n -C`): finds EVERY occurrence (including multiple matches on the same line)
   * across a single file or entire directory tree in parallel, with configurable context lines.
   */
  async searchOccurrences(
    pattern: string,
    opts?: ReadOptions & {
      path?: string;
      rootPath?: string;
      glob?: string;
      regex?: boolean;
      ignoreCase?: boolean;
      contextLines?: number;
      maxMatches?: number;
      concurrency?: number;
    },
  ): Promise<OccurrenceSearchResult> {
    const branch = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const root = normalizePath(opts?.path ?? opts?.rootPath ?? "/");
    assertAccess(actor, "read", { path: root, branch, syscall: "searchOccurrences" });

    const useRegex = opts?.regex ?? true;
    const escaped = useRegex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let re: RegExp;
    try {
      re = new RegExp(escaped, opts?.ignoreCase ? "gi" : "g");
    } catch {
      throw new PosixError("EINVAL", `invalid regex '${pattern}'`, { syscall: "searchOccurrences" });
    }

    const ctxLines = Math.max(0, Math.min(opts?.contextLines ?? 2, 10));
    const maxMatches = Math.max(1, Math.min(opts?.maxMatches ?? 500, 5000));
    const st = this.stat(root, { branch, actor });
    const targets =
      st.type === "file"
        ? [{ path: root }]
        : this.find(root, { branch, type: "file", pattern: opts?.glob, actor });

    const matches: OccurrenceMatch[] = [];
    const matchedFiles = new Set<string>();
    let truncated = false;

    await parallelMap(targets, opts?.concurrency ?? this.config.maxSearchConcurrency, async (f) => {
      if (truncated) return;
      const bytes = await this.readFile(f.path, { branch, actor });
      if (bytes.subarray(0, Math.min(bytes.byteLength, 4096)).includes(0)) return;
      const { lines } = splitLines(UTF8_DEC.decode(bytes));
      for (let ln = 0; ln < lines.length; ln++) {
        if (matches.length >= maxMatches) {
          truncated = true;
          return;
        }
        const line = lines[ln]!;
        const localRe = new RegExp(re.source, re.flags);
        let m: RegExpExecArray | null;
        while ((m = localRe.exec(line)) !== null) {
          if (matches.length >= maxMatches) {
            truncated = true;
            return;
          }
          matchedFiles.add(f.path);
          matches.push({
            path: f.path,
            line: ln + 1,
            column: m.index + 1,
            match: m[0],
            text: line,
            before: lines.slice(Math.max(0, ln - ctxLines), ln),
            after: lines.slice(ln + 1, Math.min(lines.length, ln + 1 + ctxLines)),
          });
          if (m[0].length === 0) localRe.lastIndex++;
        }
      }
    });

    matches.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column);
    return {
      pattern,
      totalMatches: matches.length,
      filesMatched: matchedFiles.size,
      truncated,
      matches,
    };
  }

  /** Multi-file search-and-replace across a workspace tree with optional `dryRun` preview. */
  async replaceInFiles(
    pattern: string,
    replacement: string,
    opts?: WriteOptions & {
      rootPath?: string;
      glob?: string;
      regex?: boolean;
      ignoreCase?: boolean;
      dryRun?: boolean;
    },
  ): Promise<{ filesChanged: number; totalReplacements: number; files: { path: string; replacements: number }[] }> {
    const branch = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const root = normalizePath(opts?.rootPath ?? "/");
    const useRegex = opts?.regex ?? false;
    const src = useRegex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(src, opts?.ignoreCase ? "gi" : "g");

    const targets = this.find(root, { branch, type: "file", pattern: opts?.glob, actor });
    const changed: { path: string; replacements: number }[] = [];
    let totalReplacements = 0;

    const isBinary = (bytes: Uint8Array) => bytes.subarray(0, Math.min(bytes.byteLength, 4096)).includes(0);
    const replaceAll = (text: string) => {
      let count = 0;
      const updated = text.replace(re, (...args) => {
        count++;
        return typeof replacement === "string" ? replacement : String(args[0]);
      });
      return { updated, count };
    };

    const countIn = (bytes: Uint8Array) => (isBinary(bytes) ? null : replaceAll(UTF8_DEC.decode(bytes)));

    for (const f of targets) {
      let count = 0;
      if (opts?.dryRun) {
        count = countIn(await this.readFile(f.path, { branch, actor }))?.count ?? 0;
      } else {
        // Applied to the file as it stands when written: a write that lands first is kept, not lost.
        await this.updateFile(f.path, "replaceInFiles", { branch, actor }, { retry: true, allowMissing: false }, (cur) => {
          const res = countIn(cur!);
          count = res?.count ?? 0;
          return count === 0 ? null : res!.updated;
        });
      }
      if (count === 0) continue;
      totalReplacements += count;
      changed.push({ path: f.path, replacements: count });
    }
    return { filesChanged: changed.length, totalReplacements, files: changed };
  }

  /** Line-by-line unified diff between two files (or the same file across two branches). */
  async diffFiles(
    pathA: string,
    pathB: string,
    opts?: ReadOptions & { branchA?: string; branchB?: string },
  ): Promise<FileDiffResult> {
    const branchA = opts?.branchA ?? opts?.branch ?? this.config.defaultBranch;
    const branchB = opts?.branchB ?? opts?.branch ?? this.config.defaultBranch;
    const textA = await this.readText(pathA, { branch: branchA, actor: opts?.actor });
    const textB = await this.readText(pathB, { branch: branchB, actor: opts?.actor });
    const a = textA === "" ? [] : textA.split("\n");
    const b = textB === "" ? [] : textB.split("\n");

    // LCS DP diff (bounded cleanly for large files)
    const m = a.length;
    const n = b.length;
    const lines: FileDiffLine[] = [];
    let added = 0;
    let removed = 0;

    if (m * n <= 400_000) {
      const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
      for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
          dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (a[i] === b[j]) {
          lines.push({ type: "context", oldLine: i + 1, newLine: j + 1, text: a[i]! });
          i++;
          j++;
        } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
          lines.push({ type: "remove", oldLine: i + 1, text: a[i]! });
          removed++;
          i++;
        } else {
          lines.push({ type: "add", newLine: j + 1, text: b[j]! });
          added++;
          j++;
        }
      }
      while (i < m) {
        lines.push({ type: "remove", oldLine: i + 1, text: a[i]! });
        removed++;
        i++;
      }
      while (j < n) {
        lines.push({ type: "add", newLine: j + 1, text: b[j]! });
        added++;
        j++;
      }
    } else {
      // Fast linear fallback for huge files
      const max = Math.max(m, n);
      for (let k = 0; k < max; k++) {
        if (k < m && k < n && a[k] === b[k]) {
          lines.push({ type: "context", oldLine: k + 1, newLine: k + 1, text: a[k]! });
        } else {
          if (k < m) {
            lines.push({ type: "remove", oldLine: k + 1, text: a[k]! });
            removed++;
          }
          if (k < n) {
            lines.push({ type: "add", newLine: k + 1, text: b[k]! });
            added++;
          }
        }
      }
    }

    const unified = [
      `--- ${branchA}:${normalizePath(pathA)}`,
      `+++ ${branchB}:${normalizePath(pathB)}`,
      ...lines.map((l) => `${l.type === "add" ? "+" : l.type === "remove" ? "-" : " "}${l.text}`),
    ].join("\n");

    return { pathA: normalizePath(pathA), pathB: normalizePath(pathB), added, removed, unified, lines };
  }

  /** Linux `du`: disk usage summary per subdirectory. */
  du(rootPath = "/", opts?: ReadOptions & { maxDepth?: number }): DuEntry[] {
    const branch = opts?.branch ?? this.config.defaultBranch;
    const norm = normalizePath(rootPath);
    const files = this.find(norm, { branch, type: "file", actor: opts?.actor });
    const maxDepth = opts?.maxDepth ?? 2;
    const baseDepth = norm === "/" ? 0 : splitPath(norm).length;
    const buckets = new Map<string, { bytes: number; files: number }>();

    const bump = (p: string, size: number) => {
      const cur = buckets.get(p) ?? { bytes: 0, files: 0 };
      cur.bytes += size;
      cur.files += 1;
      buckets.set(p, cur);
    };

    for (const f of files) {
      bump(norm, f.size);
      const parts = splitPath(f.path);
      for (let d = baseDepth + 1; d <= Math.min(parts.length - 1, baseDepth + maxDepth); d++) {
        bump("/" + parts.slice(0, d).join("/"), f.size);
      }
    }
    return [...buckets.entries()]
      .map(([path, v]) => ({ path, bytes: v.bytes, files: v.files }))
      .sort((a, b) => b.bytes - a.bytes);
  }

  /** Parallel batch file reads (`Promise.all` with bounded concurrency). */
  async batchRead(
    paths: string[],
    opts?: ReadOptions & { concurrency?: number },
  ): Promise<{ path: string; ok: boolean; content?: string; size?: number; error?: string }[]> {
    const branch = opts?.branch ?? this.config.defaultBranch;
    return parallelMap(paths, opts?.concurrency ?? this.config.maxSearchConcurrency, async (p) => {
      try {
        const text = await this.readText(p, { branch, actor: opts?.actor });
        return { path: normalizePath(p), ok: true, content: text, size: UTF8_ENC.encode(text).byteLength };
      } catch (e) {
        return { path: p, ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    });
  }

  /** Parallel batch file writes (pre-uploads CAS blobs concurrently, commits cleanly). */
  async batchWrite(
    items: { path: string; content: string | Uint8Array; mode?: number }[],
    opts?: WriteOptions & { concurrency?: number },
  ): Promise<{ path: string; ok: boolean; stat?: Stat; error?: string }[]> {
    const branch = opts?.branch ?? this.config.defaultBranch;
    return parallelMap(items, opts?.concurrency ?? this.config.maxSearchConcurrency, async (item) => {
      try {
        const stat = await this.writeFile(item.path, item.content, {
          branch,
          mode: item.mode ?? opts?.mode,
          createParents: opts?.createParents ?? true,
          actor: opts?.actor,
        });
        return { path: normalizePath(item.path), ok: true, stat };
      } catch (e) {
        return { path: item.path, ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    });
  }

  /** 4-Layer Parallel Linux FS Search (L0:cwd + L1:tree + L2:D1/FTS5 + L3:R2 deep scan). */
  async search(query: string, opts?: LayeredSearchOptions): Promise<LayeredSearchResult> {
    return executeLayeredSearch(this, query, {
      ...opts,
      searchIndex: this.searchIndex,
      defaultBranch: this.config.defaultBranch,
      defaultConcurrency: this.config.maxSearchConcurrency,
    });
  }

  /* ==================== Surgical Extensions: prepend, moveLines, unified patches, checksums, versions, trash, xattrs ==================== */

  /** Prepend UTF-8 text or bytes to the beginning of a file (creating it if missing). */
  async prepend(rawPath: string, content: Uint8Array | string, opts?: WriteOptions): Promise<Stat> {
    const branch = this.branchOf(opts);
    const norm = normalizePath(rawPath);
    const prefix = typeof content === "string" ? UTF8_ENC.encode(content) : content;
    return this.once(
      opts,
      { name: "prepend", branch, path: norm, request: [prefix, opts?.expectedVersion] },
      (claim) =>
        this.updateFile(
          norm,
          "prepend",
          { ...opts, createParents: opts?.createParents ?? true },
          { retry: true, allowMissing: true },
          (existing) => {
            const cur = existing ?? new Uint8Array(0);
            const next = new Uint8Array(prefix.byteLength + cur.byteLength);
            next.set(prefix, 0);
            next.set(cur, prefix.byteLength);
            return next;
          },
          claim,
        ),
      (stat) => stat,
    );
  }

  /** Move exact 1-indexed lines `[startLine..endLine]` from `srcPath` to `dstPath` (supports same-file or cross-file moves). */
  async moveLines(
    srcPath: string,
    dstPath: string,
    opts: WriteOptions & {
      startLine: number;
      endLine: number;
      insertMode?: "overwrite" | "append" | "insert";
      insertAfterLine?: number;
      sourceBranch?: string;
      targetBranch?: string;
    },
  ): Promise<{ srcStat: Stat; dstStat: Stat; movedLines: number; content: string }> {
    const srcBranch = opts.sourceBranch ?? opts.branch ?? this.config.defaultBranch;
    const dstBranch = opts.targetBranch ?? opts.branch ?? this.config.defaultBranch;
    const srcNorm = normalizePath(srcPath);
    const dstNorm = normalizePath(dstPath);
    type MoveResult = { srcStat: Stat; dstStat: Stat; movedLines: number; content: string };
    const sameFile = srcNorm === dstNorm && srcBranch === dstBranch;
    let extracted: string[] = [];
    let copied: { stat: Stat; copiedLines: number; content: string } | undefined;
    return this.once<MoveResult>(
      opts,
      {
        name: "moveLines",
        branch: dstBranch,
        path: `${srcNorm}->${dstNorm}`,
        access: [sameFile ? srcNorm : dstNorm],
        request: [srcBranch, opts.startLine, opts.endLine, opts.insertMode, opts.insertAfterLine, opts.expectedVersion],
      },
      async (claim) => {
        if (sameFile) {
          return this.updateFile(
            srcNorm,
            "moveLines",
            { branch: srcBranch, expectedVersion: opts.expectedVersion, actor: opts.actor },
            { retry: false, allowMissing: false },
            (bytes) => {
              const { lines, finalNewline } = splitLines(UTF8_DEC.decode(bytes!));
              const where = { path: srcNorm, syscall: "moveLines" };
              const { start: s, end: e, count } = resolveLineRange(lines.length, opts.startLine, opts.endLine, "lines", where);
              const rawAfter = resolveInsertPoint(Number.MAX_SAFE_INTEGER, opts.insertAfterLine ?? 0, where);
              extracted = lines.splice(s - 1, count);
              let insertAt = lines.length;
              if (opts.insertMode === "insert") {
                // Like `ed`'s m command: the lines cannot move to a place inside themselves.
                if (rawAfter >= s && rawAfter < e) {
                  throw new PosixError("EINVAL", `cannot move lines ${s}..${e} to after line ${rawAfter}, inside the range`, where);
                }
                // Adjust target index if lines above it were removed
                insertAt = rawAfter >= e ? rawAfter - extracted.length : rawAfter;
              } else if (opts.insertMode === "overwrite") {
                lines.length = 0;
                insertAt = 0;
              }
              lines.splice(Math.max(0, Math.min(lines.length, insertAt)), 0, ...extracted);
              return joinLines(lines, finalNewline);
            },
            claim,
          );
        }
        // Two files, two commits: the key is recorded once both have landed.
        copied = await this.copyLines(srcNorm, dstNorm, {
          ...opts,
          sourceBranch: srcBranch,
          targetBranch: dstBranch,
          idempotencyKey: undefined,
        });
        const deleted = await this.deleteLines(srcNorm, {
          branch: srcBranch,
          startLine: opts.startLine,
          endLine: opts.endLine,
          actor: opts.actor,
        });
        return deleted.stat;
      },
      (stat) =>
        copied
          ? { srcStat: stat, dstStat: copied.stat, movedLines: copied.copiedLines, content: copied.content }
          : { srcStat: stat, dstStat: stat, movedLines: extracted.length, content: extracted.join("\n") },
    );
  }

  /** Preview applying a standard unified diff (`@@ -a,b +c,d @@`) to a file without committing. */
  async previewPatch(
    rawPath: string,
    unifiedDiff: string,
    opts?: ReadOptions,
  ): Promise<PatchPreviewResult> {
    const branch = opts?.branch ?? this.config.defaultBranch;
    const norm = normalizePath(rawPath);
    const original = await this.readText(norm, { branch, actor: opts?.actor });
    const applied = applyUnifiedDiff(original, unifiedDiff, norm);
    return {
      ok: true,
      path: norm,
      branch,
      hunksApplied: applied.hunksApplied,
      added: applied.added,
      removed: applied.removed,
      unified: unifiedDiff,
      previewContent: applied.content,
    };
  }

  /**
   * Apply a verified unified diff. The patch is checked against the exact bytes it replaces,
   * inside the one read-modify-write path, so a write that lands meanwhile is never overwritten:
   * the hunks no longer match (EAGAIN), or `expectedVersion` no longer holds (EAGAIN).
   */
  async applyPatch(
    rawPath: string,
    unifiedDiff: string,
    opts?: WriteOptions,
  ): Promise<{ stat: Stat; hunksApplied: number; added: number; removed: number }> {
    const branch = this.branchOf(opts);
    const norm = normalizePath(rawPath);
    let applied: AppliedPatch | undefined;
    return this.once(
      opts,
      { name: "applyPatch", branch, path: norm, request: [unifiedDiff, opts?.expectedVersion] },
      (claim) =>
        this.updateFile(
          norm,
          "applyPatch",
          opts,
          { retry: false, allowMissing: false },
          (bytes) => {
            applied = applyUnifiedDiff(UTF8_DEC.decode(bytes!), unifiedDiff, norm);
            return applied.content;
          },
          claim,
        ),
      (stat) => ({ stat, hunksApplied: applied!.hunksApplied, added: applied!.added, removed: applied!.removed }),
    );
  }

  /** Compute or retrieve the SHA-256 content integrity digest of a file. */
  async checksum(rawPath: string, opts?: ReadOptions): Promise<ChecksumResult> {
    const branch = opts?.branch ?? this.config.defaultBranch;
    const norm = normalizePath(rawPath);
    const st = this.stat(norm, { branch, actor: opts?.actor });
    if (st.type !== "file") {
      throw new PosixError("EISDIR", "checksum requires a regular file", { path: norm, syscall: "checksum" });
    }
    const digest = st.contentHash ?? (await sha256Hex(await this.readFile(norm, { branch, actor: opts?.actor })));
    return { path: norm, branch, algorithm: "sha256", digest, size: st.size, version: st.version };
  }

  /** Verify a file's SHA-256 digest against an expected hex string. */
  async verifyChecksum(
    rawPath: string,
    expectedSha256: string,
    opts?: ReadOptions,
  ): Promise<{ valid: boolean; path: string; expected: string; actual: string; version: number }> {
    const res = await this.checksum(rawPath, opts);
    const expected = expectedSha256.replace(/^sha256:/i, "").trim().toLowerCase();
    return {
      valid: res.digest.toLowerCase() === expected,
      path: res.path,
      expected,
      actual: res.digest,
      version: res.version,
    };
  }

  /** List historical versions of a file recorded in append-only `inode_revs`. */
  listVersions(rawPath: string, opts?: ReadOptions & { limit?: number }): FileVersionInfo[] {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "read", { path: norm, branch: branchName, syscall: "listVersions" });
    const branch = this.getBranch(branchName);
    const chain = this.branchChain(branch);
    const target = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "listVersions" });
    const limit = clampLimit(opts?.limit, 50, 200);

    const seenVersions = new Map<number, FileVersionInfo>();
    for (const s of chain) {
      const rows = this.sql.all<InodeRow>(
        "SELECT * FROM inode_revs WHERE branch_id = ? AND ino = ? AND seq <= ? AND deleted = 0 ORDER BY seq DESC",
        s.branchId,
        target.ino,
        s.maxSeq,
      );
      for (const r of rows) {
        if (!seenVersions.has(r.version)) {
          seenVersions.set(r.version, {
            version: r.version,
            seq: r.seq,
            size: r.size,
            contentHash: r.content_hash,
            storage: r.storage,
            mtimeMs: r.mtime_ms,
          });
        }
      }
    }
    return [...seenVersions.values()].sort((a, b) => b.version - a.version).slice(0, limit);
  }

  /** Restore a historical version of a file as a new forward revision (non-destructive history!). */
  async restoreVersion(
    rawPath: string,
    version: number,
    opts?: WriteOptions,
  ): Promise<{ stat: Stat; restoredFromVersion: number }> {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "restoreVersion" });

    return this.once(
      opts,
      { name: "restoreVersion", branch: branchName, path: norm, request: [version, opts?.expectedVersion] },
      async (claim) => {
        const chain = this.branchChain(this.getBranch(branchName));
        const target = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "restoreVersion" });
        if (!isFile(target.inode.mode)) {
          throw new PosixError("EISDIR", "restoreVersion requires a regular file", { path: norm, syscall: "restoreVersion" });
        }

        let historical: InodeRow | null = null;
        for (const s of chain) {
          const row = this.sql.first<InodeRow>(
            "SELECT * FROM inode_revs WHERE branch_id = ? AND ino = ? AND version = ? AND seq <= ? AND deleted = 0 ORDER BY seq DESC LIMIT 1",
            s.branchId,
            target.ino,
            version,
            s.maxSeq,
          );
          if (row) {
            historical = row;
            break;
          }
        }
        if (!historical) {
          throw new PosixError("ENOENT", `version ${version} not found for '${norm}'`, {
            path: norm,
            syscall: "restoreVersion",
          });
        }

        const bytes = await this.materializeInode(historical);
        // Pinned to the version the history was read against: if the file changed meanwhile,
        // the restore would land on content the caller has not seen, so fail instead.
        const nextStat = await this.updateFile(
          norm,
          "restoreVersion",
          { ...opts, branch: branchName, actor, expectedVersion: opts?.expectedVersion ?? target.inode.version },
          { retry: false, allowMissing: false },
          () => bytes,
          claim,
        );
        this.audit(actor, branchName, "restore_version", norm, `v${version} -> v${nextStat.version}`);
        return nextStat;
      },
      (stat) => ({ stat, restoredFromVersion: version }),
    );
  }

  /** Reversible deletion: unlink dentry while preserving inode + CAS blobs in `trash_entries`. */
  trash(rawPath: string, opts?: { branch?: string; actor?: ActorContext }): TrashEntry {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "trash" });
    if (norm === "/") throw new PosixError("EINVAL", "cannot trash root directory", { path: "/", syscall: "trash" });

    let seq = 0;
    const entry = this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      this.checkWriteLock(branch.id, norm, actor);
      const chain = this.branchChain(branch);
      const target = this.resolveAt(chain, norm, { followLastSymlink: false, syscall: "trash" });
      seq = this.nextSeq();
      const ts = this.now();
      const trashId = `tr_${ts.toString(36)}_${seq.toString(36)}`;
      this.writeDentryRev(branch.id, target.parentIno, target.name, seq, null, 1);
      // Keep inode alive (deleted = 0) so restoreTrash is O(1) and GC respects it
      this.sql.run(
        `INSERT INTO trash_entries (id, branch_id, original_path, parent_ino, name, child_ino, deleted_at, deleted_by, restored_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        trashId,
        branch.id,
        norm,
        target.parentIno,
        target.name,
        target.ino,
        ts,
        actor.agent,
      );
      const parentRow = this.readInodeAt(chain, target.parentIno)!;
      this.writeInodeRev(branch.id, seq, {
        ...parentRow,
        mtime_ms: ts,
        ctime_ms: ts,
        version: parentRow.version + 1,
      });
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branchName, "trash", norm, trashId);
      return {
        id: trashId,
        originalPath: norm,
        branch: branchName,
        deletedAtMs: ts,
        deletedBy: actor.agent,
        size: target.inode.size,
        type: fileTypeOf(target.inode.mode),
      } satisfies TrashEntry;
    });

    this.emitWatch(seq, branchName, "DELETE", norm, actor);
    return entry;
  }

  /** List active (unrestored) entries in the branch's reversible trash. */
  listTrash(opts?: { branch?: string; limit?: number; actor?: ActorContext }): TrashEntry[] {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    assertAccess(actor, "read", { branch: branchName, syscall: "listTrash" });
    const branch = this.getBranch(branchName);
    const chain = this.branchChain(branch);
    const limit = clampLimit(opts?.limit, 100, 500);

    const rows = this.sql.all<{
      id: string;
      original_path: string;
      child_ino: number;
      deleted_at: number;
      deleted_by: string;
    }>(
      `SELECT id, original_path, child_ino, deleted_at, deleted_by
       FROM trash_entries
       WHERE branch_id = ? AND restored_at IS NULL
       ORDER BY deleted_at DESC
       LIMIT ?`,
      branch.id,
      limit,
    );
    return rows.map((r) => {
      const node = this.readInodeAt(chain, r.child_ino);
      return {
        id: r.id,
        originalPath: r.original_path,
        branch: branchName,
        deletedAtMs: r.deleted_at,
        deletedBy: r.deleted_by,
        size: node?.size ?? 0,
        type: node ? fileTypeOf(node.mode) : "file",
      };
    });
  }

  /** Restore a previously trashed file or directory back to its original (or custom) path. */
  restoreTrash(
    trashId: string,
    opts?: { restorePath?: string; actor?: ActorContext },
  ): { restoredPath: string; branch: string; stat: Stat } {
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const row = this.sql.first<{
      id: string;
      branch_id: number;
      original_path: string;
      child_ino: number;
      restored_at: number | null;
    }>("SELECT * FROM trash_entries WHERE id = ?", trashId);
    if (!row || row.restored_at !== null) {
      throw new PosixError("ENOENT", `trash entry '${trashId}' not found or already restored`, {
        syscall: "restoreTrash",
      });
    }
    const branch = this.getBranchById(row.branch_id);
    const dstPath = normalizePath(opts?.restorePath ?? row.original_path);
    assertAccess(actor, "write", { path: dstPath, branch: branch.name, syscall: "restoreTrash" });

    let seq = 0;
    const stat = this.sql.transaction(() => {
      this.ensureParentsInTx(branch.id, dirname(dstPath), actor);
      const chain = this.branchChain(this.getBranchById(branch.id));
      const parent = this.resolveAt(chain, dirname(dstPath), { followLastSymlink: true, syscall: "restoreTrash" });
      const name = basename(dstPath);
      if (this.readDentryAt(chain, parent.ino, name) !== null) {
        throw new PosixError("EEXIST", `cannot restore trash: '${dstPath}' already exists`, {
          path: dstPath,
          syscall: "restoreTrash",
        });
      }
      const inode = this.readInodeAt(chain, row.child_ino);
      if (!inode) {
        throw new PosixError("ENOENT", `trashed inode ${row.child_ino} is no longer available`, {
          path: dstPath,
          syscall: "restoreTrash",
        });
      }
      seq = this.nextSeq();
      const ts = this.now();
      this.writeDentryRev(branch.id, parent.ino, name, seq, row.child_ino, 0);
      this.sql.run("UPDATE trash_entries SET restored_at = ? WHERE id = ?", ts, trashId);
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branch.name, "restore_trash", dstPath, trashId);
      return this.toStat(inode);
    });

    this.emitWatch(seq, branch.name, "CREATE", dstPath, actor);
    return { restoredPath: dstPath, branch: branch.name, stat };
  }

  /** Set a custom extended attribute on a file or directory (`setfattr`). */
  setXattr(
    rawPath: string,
    name: string,
    value: string,
    opts?: { branch?: string; actor?: ActorContext },
  ): { path: string; name: string; value: string } {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "setxattr" });
    assertXattrName(name, norm, "setxattr");

    this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      const chain = this.branchChain(branch);
      const target = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "setxattr" });
      const seq = this.nextSeq();
      this.sql.run(
        "INSERT INTO xattrs (branch_id, ino, name, seq, value, deleted) VALUES (?, ?, ?, ?, ?, 0)",
        branch.id,
        target.ino,
        name,
        seq,
        value,
      );
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branchName, "setxattr", norm, name);
    });
    return { path: norm, name, value };
  }

  /** Read a custom extended attribute (`getfattr`). */
  getXattr(rawPath: string, name: string, opts?: ReadOptions): string | null {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "read", { path: norm, branch: branchName, syscall: "getxattr" });
    const branch = this.getBranch(branchName);
    const chain = this.branchChain(branch);
    const target = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "getxattr" });

    for (const s of chain) {
      const row = this.sql.first<{ value: string | null; deleted: number }>(
        "SELECT value, deleted FROM xattrs WHERE branch_id = ? AND ino = ? AND name = ? AND seq <= ? ORDER BY seq DESC LIMIT 1",
        s.branchId,
        target.ino,
        name,
        s.maxSeq,
      );
      if (row) return row.deleted ? null : row.value;
    }
    return null;
  }

  /** List all live extended attributes on a file or directory (`listxattr`). */
  listXattr(rawPath: string, opts?: ReadOptions): Record<string, string> {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "read", { path: norm, branch: branchName, syscall: "listxattr" });
    const branch = this.getBranch(branchName);
    const chain = this.branchChain(branch);
    const target = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "listxattr" });

    const seen = new Map<string, string | null>();
    for (const s of chain) {
      const rows = this.sql.all<{ name: string; value: string | null; deleted: number }>(
        `SELECT x1.name, x1.value, x1.deleted FROM xattrs x1
         INNER JOIN (
           SELECT name, MAX(seq) AS max_seq
           FROM xattrs
           WHERE branch_id = ? AND ino = ? AND seq <= ?
           GROUP BY name
         ) x2 ON x1.name = x2.name AND x1.seq = x2.max_seq
         WHERE x1.branch_id = ? AND x1.ino = ?`,
        s.branchId,
        target.ino,
        s.maxSeq,
        s.branchId,
        target.ino,
      );
      for (const r of rows) {
        if (!seen.has(r.name)) seen.set(r.name, r.deleted ? null : r.value);
      }
    }
    const out: Record<string, string> = {};
    for (const [k, v] of seen.entries()) {
      if (v !== null) out[k] = v;
    }
    return out;
  }

  /** Remove an extended attribute (`removexattr`). */
  removeXattr(rawPath: string, name: string, opts?: { branch?: string; actor?: ActorContext }): void {
    const branchName = opts?.branch ?? this.config.defaultBranch;
    const actor = opts?.actor ?? DEFAULT_ACTOR;
    const norm = normalizePath(rawPath);
    assertAccess(actor, "write", { path: norm, branch: branchName, syscall: "removexattr" });

    this.sql.transaction(() => {
      const branch = this.getBranch(branchName);
      const chain = this.branchChain(branch);
      const target = this.resolveAt(chain, norm, { followLastSymlink: true, syscall: "removexattr" });
      const seq = this.nextSeq();
      this.sql.run(
        "INSERT INTO xattrs (branch_id, ino, name, seq, value, deleted) VALUES (?, ?, ?, ?, NULL, 1)",
        branch.id,
        target.ino,
        name,
        seq,
      );
      this.bumpHeadSeq(branch.id, seq);
      this.audit(actor, branchName, "removexattr", norm, name);
    });
  }
}

/** Text of a line slice for cat/head/tail; `final` adds the file's last newline when the slice ends there. */
function sliceContent(slice: readonly string[], start: number, numberLines: boolean | undefined, final: boolean): string {
  const body = numberLines ? slice.map((line, i) => `${String(start + i).padStart(5)} | ${line}`) : slice;
  return joinLines(body, final);
}

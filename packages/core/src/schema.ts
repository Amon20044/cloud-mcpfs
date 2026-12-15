/**
 * SQLite schema for Cloud MCPFS — Linux VFS inodes + overlayfs-style O(1) CoW branches.
 *
 * Design principles:
 * - Every mutation on a branch appends an immutable versioned row tagged with `seq`
 *   (strictly monotonic within the workspace).
 * - A child branch records `(parent_id, base_seq)` in 1 row -> O(1) CoW fork regardless of
 *   workspace file count or size, and parent mutations after `base_seq` never bleed into child.
 * - Snapshots record `(branch_id, seq)` in 1 row -> O(1) instant snapshots. Restore appends one
 *   revision that rewinds what changed since the snapshot (cost grows with those changes).
 * - Small files (<= 16 KiB) store bytes inline in `inode_revs.inline_data`; larger files
 *   reference immutable FastCDC chunks in `inode_chunks` -> R2 CAS `blobs`.
 *
 * Integrity rules live in the schema, not only in engine code (see docs/ENGINEERING.md):
 * - CHECK constraints pin every enum-like column and every count or size to its legal range.
 * - Branch-owned rows reference `branches(id)` with ON DELETE CASCADE, so deleting a branch
 *   can't leave revisions, xattrs, locks or trash behind. Snapshots and child forks use
 *   RESTRICT: a branch they point at can't be deleted.
 * - No index repeats a primary key. SQLite walks a primary key backwards just as fast, so a
 *   `seq DESC` copy of `(branch_id, ino, seq)` only doubled the write cost.
 *
 * This is the schema at SCHEMA_VERSION. Existing databases reach it through the numbered
 * steps in migrations.ts. Never edit a released table here without adding a migration.
 */

export const MCPFS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspace_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS branches (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE CHECK (length(name) > 0),
  parent_id   INTEGER REFERENCES branches(id) ON DELETE RESTRICT,
  base_seq    INTEGER NOT NULL DEFAULT 0 CHECK (base_seq >= 0),
  head_seq    INTEGER NOT NULL DEFAULT 0 CHECK (head_seq >= base_seq),
  created_at  INTEGER NOT NULL,
  created_by  TEXT NOT NULL,
  CHECK (parent_id IS NULL OR parent_id <> id)
);

-- Versioned POSIX inodes (append-only per branch/seq so snapshots & parent forks stay frozen)
CREATE TABLE IF NOT EXISTS inode_revs (
  branch_id    INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  ino          INTEGER NOT NULL CHECK (ino >= 1),
  seq          INTEGER NOT NULL CHECK (seq >= 1),
  deleted      INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  mode         INTEGER NOT NULL,
  uid          INTEGER NOT NULL DEFAULT 0 CHECK (uid >= 0),
  gid          INTEGER NOT NULL DEFAULT 0 CHECK (gid >= 0),
  size         INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
  nlink        INTEGER NOT NULL DEFAULT 1 CHECK (nlink >= 0),
  version      INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  content_hash TEXT,
  storage      TEXT NOT NULL DEFAULT 'none' CHECK (storage IN ('none', 'inline', 'cas')),
  inline_data  BLOB,
  symlink_tgt  TEXT,
  chunk_count  INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  atime_ms     INTEGER NOT NULL,
  mtime_ms     INTEGER NOT NULL,
  ctime_ms     INTEGER NOT NULL,
  PRIMARY KEY (branch_id, ino, seq),
  CHECK (storage <> 'cas' OR content_hash IS NOT NULL),
  CHECK (storage = 'inline' OR inline_data IS NULL)
);

-- Versioned POSIX directory entries (parent_ino, name) -> child_ino (deleted=1 is a tombstone)
CREATE TABLE IF NOT EXISTS dentry_revs (
  branch_id   INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  parent_ino  INTEGER NOT NULL CHECK (parent_ino >= 1),
  name        TEXT NOT NULL CHECK (length(name) > 0 AND instr(name, '/') = 0),
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  child_ino   INTEGER,
  deleted     INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  PRIMARY KEY (branch_id, parent_ino, name, seq),
  CHECK (deleted = 1 OR child_ino IS NOT NULL)
);

-- Content-Defined Chunk manifests for CAS-backed files (keyed by file content_hash -> deduped!)
-- No foreign key to blobs: gc removes a blob row and its manifests in one transaction, in
-- whichever order its plan lists them.
CREATE TABLE IF NOT EXISTS file_manifests (
  content_hash TEXT NOT NULL CHECK (length(content_hash) > 0),
  ord          INTEGER NOT NULL CHECK (ord >= 0),
  chunk_hash   TEXT NOT NULL CHECK (length(chunk_hash) > 0),
  offset_bytes INTEGER NOT NULL CHECK (offset_bytes >= 0),
  length_bytes INTEGER NOT NULL CHECK (length_bytes > 0),
  PRIMARY KEY (content_hash, ord)
);

CREATE INDEX IF NOT EXISTS idx_file_manifests_chunk
  ON file_manifests (chunk_hash);

-- Content-Addressable Storage registry (tracks blobs stored in R2/S3, with their object key)
CREATE TABLE IF NOT EXISTS blobs (
  hash        TEXT PRIMARY KEY CHECK (length(hash) > 0),
  size        INTEGER NOT NULL CHECK (size >= 0),
  r2_key      TEXT NOT NULL CHECK (length(r2_key) > 0),
  created_at  INTEGER NOT NULL
);

-- Named O(1) point-in-time snapshots
CREATE TABLE IF NOT EXISTS snapshots (
  name        TEXT PRIMARY KEY CHECK (length(name) > 0),
  branch_id   INTEGER NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  seq         INTEGER NOT NULL CHECK (seq >= 0),
  message     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  created_by  TEXT NOT NULL
);

-- Completed merges. The next merge between the same two branches (either way) starts from
-- the source as it was merged here, so changes merged once are not seen as conflicts again.
CREATE TABLE IF NOT EXISTS merges (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  source_branch_id  INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  target_branch_id  INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  source_seq        INTEGER NOT NULL CHECK (source_seq >= 0),
  target_seq        INTEGER NOT NULL CHECK (target_seq >= 0),
  created_at        INTEGER NOT NULL,
  created_by        TEXT NOT NULL,
  CHECK (source_branch_id != target_branch_id)
);
CREATE INDEX IF NOT EXISTS idx_merges_pair ON merges(target_branch_id, source_branch_id);

-- Advisory POSIX locks (flock-style shared/exclusive with TTL lease)
CREATE TABLE IF NOT EXISTS locks (
  branch_id    INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  path         TEXT NOT NULL CHECK (length(path) > 0),
  holder       TEXT NOT NULL CHECK (length(holder) > 0),
  mode         TEXT NOT NULL CHECK (mode IN ('shared', 'exclusive')),
  expires_at   INTEGER NOT NULL,
  PRIMARY KEY (branch_id, path, holder)
);

-- Per-agent audit trail (newest first is a rowid scan backwards; no extra index needed)
CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_ms       INTEGER NOT NULL,
  agent       TEXT NOT NULL,
  branch      TEXT NOT NULL,
  op          TEXT NOT NULL,
  path        TEXT NOT NULL,
  detail      TEXT
);

-- Idempotent mutation replay ledger (prevents duplicate agent retries from re-applying edits).
-- A row is written in the same transaction as the write it guards. request_hash fingerprints
-- the call's arguments, so a key reused for a different request is refused instead of replayed;
-- seq is the commit the row belongs to, so restoring a snapshot forgets keys made after it.
-- Both are NULL on rows written before schema version 3.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key          TEXT PRIMARY KEY,
  op           TEXT NOT NULL,
  branch       TEXT NOT NULL,
  path         TEXT NOT NULL,
  result_json  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  request_hash TEXT,
  seq          INTEGER
);
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_branch ON idempotency_keys(branch);

-- Branch-scoped versioned POSIX extended attributes (setfattr / getfattr / listxattr / removexattr)
CREATE TABLE IF NOT EXISTS xattrs (
  branch_id   INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  ino         INTEGER NOT NULL CHECK (ino >= 1),
  name        TEXT NOT NULL CHECK (length(name) > 0),
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  value       TEXT,
  deleted     INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  PRIMARY KEY (branch_id, ino, name, seq),
  CHECK (deleted = 1 OR value IS NOT NULL)
);

-- Reversible trash ledger (allows safe undo of deleted files/directories before GC)
CREATE TABLE IF NOT EXISTS trash_entries (
  id            TEXT PRIMARY KEY CHECK (length(id) > 0),
  branch_id     INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  original_path TEXT NOT NULL CHECK (length(original_path) > 0),
  parent_ino    INTEGER NOT NULL CHECK (parent_ino >= 1),
  name          TEXT NOT NULL CHECK (length(name) > 0),
  child_ino     INTEGER NOT NULL CHECK (child_ino >= 1),
  deleted_at    INTEGER NOT NULL,
  deleted_by    TEXT NOT NULL,
  restored_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_trash_branch
  ON trash_entries (branch_id, restored_at, deleted_at DESC);
`;

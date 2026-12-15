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
 */

export const MCPFS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspace_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS branches (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  parent_id   INTEGER REFERENCES branches(id),
  base_seq    INTEGER NOT NULL DEFAULT 0,
  head_seq    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  created_by  TEXT NOT NULL
);

-- Versioned POSIX inodes (append-only per branch/seq so snapshots & parent forks stay frozen)
CREATE TABLE IF NOT EXISTS inode_revs (
  branch_id    INTEGER NOT NULL,
  ino          INTEGER NOT NULL,
  seq          INTEGER NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  mode         INTEGER NOT NULL,
  uid          INTEGER NOT NULL DEFAULT 0,
  gid          INTEGER NOT NULL DEFAULT 0,
  size         INTEGER NOT NULL DEFAULT 0,
  nlink        INTEGER NOT NULL DEFAULT 1,
  version      INTEGER NOT NULL DEFAULT 1,
  content_hash TEXT,
  storage      TEXT NOT NULL DEFAULT 'none', -- 'none' | 'inline' | 'cas'
  inline_data  BLOB,
  symlink_tgt  TEXT,
  chunk_count  INTEGER NOT NULL DEFAULT 0,
  atime_ms     INTEGER NOT NULL,
  mtime_ms     INTEGER NOT NULL,
  ctime_ms     INTEGER NOT NULL,
  PRIMARY KEY (branch_id, ino, seq)
);

CREATE INDEX IF NOT EXISTS idx_inode_revs_lookup
  ON inode_revs (branch_id, ino, seq DESC);

-- Versioned POSIX directory entries (parent_ino, name) -> child_ino (NULL/deleted=1 is a tombstone)
CREATE TABLE IF NOT EXISTS dentry_revs (
  branch_id   INTEGER NOT NULL,
  parent_ino  INTEGER NOT NULL,
  name        TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  child_ino   INTEGER,
  deleted     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (branch_id, parent_ino, name, seq)
);

CREATE INDEX IF NOT EXISTS idx_dentry_revs_dir
  ON dentry_revs (branch_id, parent_ino, name, seq DESC);

-- Content-Defined Chunk manifests for CAS-backed files (keyed by file content_hash -> deduped!)
CREATE TABLE IF NOT EXISTS file_manifests (
  content_hash TEXT NOT NULL,
  ord          INTEGER NOT NULL,
  chunk_hash   TEXT NOT NULL,
  offset_bytes INTEGER NOT NULL,
  length_bytes INTEGER NOT NULL,
  PRIMARY KEY (content_hash, ord)
);

CREATE INDEX IF NOT EXISTS idx_file_manifests_chunk
  ON file_manifests (chunk_hash);

-- Tenant-scoped Content-Addressable Storage registry (tracks blobs stored in R2/S3)
CREATE TABLE IF NOT EXISTS blobs (
  hash        TEXT PRIMARY KEY,
  size        INTEGER NOT NULL,
  r2_key      TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

-- Named O(1) point-in-time snapshots
CREATE TABLE IF NOT EXISTS snapshots (
  name        TEXT PRIMARY KEY,
  branch_id   INTEGER NOT NULL REFERENCES branches(id),
  seq         INTEGER NOT NULL,
  message     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  created_by  TEXT NOT NULL
);

-- Advisory POSIX locks (flock-style shared/exclusive with TTL lease)
CREATE TABLE IF NOT EXISTS locks (
  branch_id    INTEGER NOT NULL,
  path         TEXT NOT NULL,
  holder       TEXT NOT NULL,
  mode         TEXT NOT NULL, -- 'shared' | 'exclusive'
  expires_at   INTEGER NOT NULL,
  PRIMARY KEY (branch_id, path, holder)
);

-- Per-agent audit trail
CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_ms       INTEGER NOT NULL,
  agent       TEXT NOT NULL,
  branch      TEXT NOT NULL,
  op          TEXT NOT NULL,
  path        TEXT NOT NULL,
  detail      TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_log_ts
  ON audit_log (id DESC);

-- Idempotent mutation replay ledger (prevents duplicate agent retries from re-applying edits)
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key         TEXT PRIMARY KEY,
  op          TEXT NOT NULL,
  branch      TEXT NOT NULL,
  path        TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

-- Branch-scoped versioned POSIX extended attributes (setfattr / getfattr / listxattr / removexattr)
CREATE TABLE IF NOT EXISTS xattrs (
  branch_id   INTEGER NOT NULL,
  ino         INTEGER NOT NULL,
  name        TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  value       TEXT,
  deleted     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (branch_id, ino, name, seq)
);

CREATE INDEX IF NOT EXISTS idx_xattrs_lookup
  ON xattrs (branch_id, ino, name, seq DESC);

-- Reversible trash ledger (allows safe undo of deleted files/directories before GC)
CREATE TABLE IF NOT EXISTS trash_entries (
  id            TEXT PRIMARY KEY,
  branch_id     INTEGER NOT NULL,
  original_path TEXT NOT NULL,
  parent_ino    INTEGER NOT NULL,
  name          TEXT NOT NULL,
  child_ino     INTEGER NOT NULL,
  deleted_at    INTEGER NOT NULL,
  deleted_by    TEXT NOT NULL,
  restored_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_trash_branch
  ON trash_entries (branch_id, restored_at, deleted_at DESC);
`;

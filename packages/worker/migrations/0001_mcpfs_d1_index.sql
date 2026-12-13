-- Cloud MCPFS Optional Global Search Index (Cloudflare D1 FTS5)
-- Apply with: wrangler d1 execute <YOUR_D1_NAME> --remote --file migrations/0001_mcpfs_d1_index.sql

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

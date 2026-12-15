-- Cloud MCPFS search index, migration 2
-- UNIQUE(workspace, branch, path) on mcpfs_files already builds an index on these columns,
-- so idx_mcpfs_files_scope from 0001 was a second copy that every insert had to update.
-- Apply with: wrangler d1 execute <YOUR_D1_NAME> --remote --file migrations/0002_drop_duplicate_scope_index.sql

DROP INDEX IF EXISTS idx_mcpfs_files_scope;

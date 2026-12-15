# Cloud-MCPFS Filesystem Reference

## Path & Navigation Model

- All paths are canonical POSIX paths rooted at `/` (e.g., `/src/index.ts`).
- `SessionNavigator` (`@cloud-mcpfs/core`) provides session-isolated `pwd`, `cd`, `pushd`, `popd`, and `dirs` so parallel agents never clobber each other's working directory.
- Moving or renaming a directory (`fs_mv`) is an atomic SQLite metadata dentry swap (`O(1)` regardless of subtree size; zero R2 object copies).

## Surgical Editing Patterns

| Task | Preferred Tool | Why |
| --- | --- | --- |
| Read specific lines | `fs_cat` (`startLine`, `endLine`, `numberLines: true`) | Minimizes context tokens |
| Replace line range | `fs_edit_lines` (`expectedVersion`, `idempotencyKey`) | Atomic, conflict-safe, retry-safe |
| Apply unified diff | `fs_preview_patch` -> `fs_apply_patch` | Verifies context lines before commit |
| Move code block | `fs_move_lines` | Atomic same-file or cross-file relocation |
| Copy slice across branches | `fs_copy_lines` (`sourceBranch`, `targetBranch`) | Zero manual re-typing |
| Multi-file refactor | `fs_replace_in_files` (`dryRun: true` first) | Preview impact before writing |
| Prepend header / append log | `fs_prepend` / `fs_append` | Avoids full read-modify-write in prompt |

## Integrity, Versioning & Safe Recovery

- **Per-file history:** Every write appends an immutable `inode_revs` row. Inspect with `fs_list_versions` and recover any older revision non-destructively with `fs_restore_version`.
- **Reversible delete:** `fs_trash` unlinks the dentry while keeping the inode and R2 CAS chunks pinned against GC. List with `fs_list_trash`, restore with `fs_restore_trash`.
- **Digests:** `fs_checksum` returns SHA-256 or verifies against `expectedSha256`.
- **Extended attributes:** `fs_setfattr` / `fs_getfattr` attach branch-scoped custom metadata (provenance, tags, review status) without altering file bytes.

## POSIX Error Semantics

- `ENOENT` (404): Path, branch, snapshot, or version does not exist.
- `EEXIST` (409): Target already exists, or `idempotencyKey` reused for a different path/operation.
- `EAGAIN` (409): Optimistic version mismatch (`expectedVersion`), patch context mismatch, or active `flock` conflict — re-read latest state and retry safely.
- `EACCES` (403): Actor RBAC scope, prefix allowlist, or branch policy denied the operation.
- `EISDIR` / `ENOTDIR` / `ENOTEMPTY` / `ELOOP` / `EINVAL`: Authentic Linux semantic errors.

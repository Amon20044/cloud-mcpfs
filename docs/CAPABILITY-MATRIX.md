# Cloud-MCPFS Capability Matrix (Phase 00 Audit)

This document honestly reconciles the full Cloud-MCPFS 6-system specification against what is **implemented & verified today** in this repository versus what exists as **typed extension contracts / roadmap modules**, and explicitly lists kernel-level POSIX features we **do not claim**.

---

## 1. Six Modular Systems Status

| # | System | Status | What Exists in Repository Today |
| :-: | --- | --- | --- |
| **01** | **Cloud File System** | **Implemented & Verified** | `LinuxVfsEngine` (`@cloud-mcpfs/core`): inode/dentry overlay MVCC, FastCDC CAS (R2/S3), inline SQLite `<=16 KiB`, 67 canonical tools, surgical line & unified-diff editing, `idempotencyKey`, `expectedVersion` CAS, `flock`, RBAC, audit log, per-file version history, reversible trash, branch-scoped xattrs, session-isolated `SessionNavigator`, Python FUSE3 bridge. |
| **02** | **Cloud Memory** | **Implemented & Verified** | `AgentMemory` (`@cloud-mcpfs/core`) + `RemoteAgentMemory` (`@cloud-mcpfs/sdk`): 4 configurable tiers (`working`, `episodic`, `semantic`, `procedural`), parallel 4-layer recall, `list`, `update`, `supersede` (xattr provenance), `exportAll`, O(1) session CoW fork/consolidate, O(1) checkpoint/rollback. |
| **03** | **Cloud Workspace** | **Implemented & Verified** | Sharded SQLite Durable Object per workspace (`McpfsWorkspace`), O(1) CoW `fork`, named `snapshot`, instant `restore`, `diff`, 3-way `merge` with structured conflict detection, Hibernatable WebSocket `inotify` watch, deferred grace-period GC. |
| **04** | **Cloud Computer** | **Contract Defined · Provider Roadmap** | Provider-agnostic TypeScript interfaces exported in `@cloud-mcpfs/core` (`ComputeProvider`, `ComputerSpec`, `ComputerStatus`, `ExecutionRequest`, `Checkpoint`). Concrete adapters (Cloudflare Sandbox, Docker, K8s, GPU) are planned as optional add-on packages (`@cloud-mcpfs/compute-*`) so core storage never depends on compute. |
| **05** | **Cloud Knowledge (Bulk Ingestion)** | **Contract Defined · Pipeline Roadmap** | Provider-agnostic interfaces exported in `@cloud-mcpfs/core` (`SourceConnector`, `DiscoveryRequest`, `SourceReference`, `SourceProvenance`). Durable queue workers, resumable streaming fetchers, and extraction plugins are planned as optional `@cloud-mcpfs/ingestion`. |
| **06** | **Cloud Agent Runtime (24×7 Jobs)** | **Contract Defined · Runtime Roadmap** | Interfaces exported in `@cloud-mcpfs/core` (`DurableJobSpec`, `ResourceLease`, `JobState`). Cloudflare Queues / Workflows / Cron Triggers orchestration & orphan compute reconciliation are planned as optional `@cloud-mcpfs/runtime`. |

---

## 2. Detailed Linux Filesystem Operations Matrix

### A. Navigation & Directory Management
| Operation | Status | Implementation |
| --- | --- | --- |
| `pwd`, `cd`, `pushd`, `popd`, `dirs` | **Implemented** | Session-scoped `SessionNavigator` in `packages/core/src/session.ts` |
| `ls`, `tree`, `mkdir` (`-p`), `rmdir` | **Implemented** | `vfs.readdir`, `vfs.tree`, `vfs.mkdir`, `vfs.rmdir` + MCP tools |
| `realpath`, `dirname`, `basename` | **Implemented** | `normalizePath`, `dirname`, `basename` in `packages/core/src/path.ts` |
| `mount` / `umount` namespaces | **Roadmap** | Planned multi-workspace virtual mount table |

### B. File Creation, Modification & Deletion
| Operation | Status | Implementation |
| --- | --- | --- |
| `touch`, `cp` (O(1) CoW), `mv` (O(1) atomic), `rm` (`-rf`), `unlink` | **Implemented** | `vfs.touch`, `vfs.copyFile`, `vfs.rename`, `vfs.rm`, `vfs.unlink` |
| `truncate`, `ln` (hardlink), `ln -s` (symlink), `readlink` | **Implemented** | Full inode `nlink` tracking + `SYMLOOP_MAX` (`ELOOP`) protection |
| `trash`, `list_trash`, `restore_trash` | **Implemented** | Reversible trash table protected from GC in `vfs.ts` |
| `cp -r`, `tee`, `mktemp`, `fallocate`, batch `rename` | **Roadmap** | Planned convenience wrappers over existing core primitives |

### C. File Reading & Inspection
| Operation | Status | Implementation |
| --- | --- | --- |
| `cat`, `cat_range` (`startLine..endLine`, `nl`), `head`, `tail`, `wc` | **Implemented** | `vfs.cat`, `vfs.head`, `vfs.tail`, `vfs.wc` |
| `read`, `pread` (byte range), `batch_read` (parallel) | **Implemented** | Byte-range chunk overlap fetching in `materializeInode` |
| `stat`, `lstat`, `access`, `du`, `df`/`statfs` | **Implemented** | `vfs.stat`, `vfs.lstat`, `vfs.access`, `vfs.du`, `vfs.statfs` |
| Direct edge-cached blob download | **Implemented** | `/v1/blobs/:hash` in `@cloud-mcpfs/worker` |
| `tail_follow`, `read_stream` (multipart), `hexdump`, `strings`, `file` | **Roadmap** | Live `inotify` WS exists; streaming helpers & binary inspectors planned |

### D. Surgical Editing & Concurrency Safety
| Operation | Status | Implementation |
| --- | --- | --- |
| `write`, `pwrite`, `append`, `prepend`, `batch_write` | **Implemented** | Full `expectedVersion` + `idempotencyKey` support |
| `edit` (search/replace), `edit_lines`, `insert_lines`, `delete_lines` | **Implemented** | Atomic 1-indexed line editing with optimistic CAS |
| `copy_lines`, `move_lines` (same-file or cross-file/branch) | **Implemented** | `vfs.copyLines`, `vfs.moveLines` |
| `preview_patch`, `apply_patch` (unified diff `@@` hunks) | **Implemented** | Strict context verification + `EAGAIN` on conflict |
| `replace_in_files` (with `dryRun`), `search_occurrences` (`grep -n -C`) | **Implemented** | Parallel workspace search & bulk replace |
| `transform_file` (registered AST/formatter transforms) | **Roadmap** | Planned plugin hook |

### E. Search & Discovery (4-Layer Engine)
| Capability | Status | Implementation |
| --- | --- | --- |
| 4-layer parallel search (`L0:cwd`, `L1:tree`, `L2:D1 FTS5`, `L3:R2`) | **Implemented** | `executeLayeredSearch` in `packages/core/src/search.ts` |
| Modes (`quick`, `balanced`, `deep`, `adaptive`) | **Implemented** | Configurable layer selection per query |
| Structured filters (`pathPrefix`, `glob`, `extensions`, `exclude`, `minSize`, `maxSize`) | **Implemented** | Filtered against authoritative VFS metadata |
| Resource budgets & telemetry (`deadlineMs`, `maxScanBytes`, `maxStorageRequests`, `complete`, `usage`) | **Implemented** | Prevents runaway R2 scans; reports `budgetExceeded` |
| `find`, `grep`, `search_occurrences` | **Implemented** | Regex & literal parallel scanning |
| Resumable cursor pagination (`exhaustive` mode) | **Roadmap** | Planned for >100K-file scans |

### F. Integrity, Versioning, Permissions & Watch
| Capability | Status | Implementation |
| --- | --- | --- |
| `diff_files`, `diff` (branches/snapshots), `checksum`, `verify_checksum` | **Implemented** | LCS unified diff + SHA-256 verification |
| `list_versions`, `restore_version` | **Implemented** | Reads immutable `inode_revs`; restores as new forward version |
| `fork`, `snapshot`, `restore`, `merge` (3-way conflict detection) | **Implemented** | Overlay MVCC in SQLite DO. `restore` appends a revision that rewinds files, directories, xattrs and the trash; newer snapshots and later forks stay valid |
| `chmod`, `chown`, `utimes`, `flock` / `funlock`, RBAC, `audit_log` | **Implemented** | Server-side `ActorContext` authorization + TTL locks |
| `setfattr`, `getfattr`, `listxattr`, `removexattr` | **Implemented** | Branch-scoped versioned `xattrs` table |
| Live change stream (`inotify`) | **Implemented** | Hibernatable WebSocket `/watch` in Durable Object |
| `tar` / `zip` / `gzip` / `zstd` / `rsync` / multipart transfers | **Roadmap** | Planned `@cloud-mcpfs/transfer` module |

---

## 3. Explicitly NOT Claimed

To maintain strict engineering honesty, Cloud-MCPFS **does not claim** and **does not advertise**:
- Kernel `mmap()` memory-mapped file I/O
- Block or character device files (`/dev/*`)
- Unix domain sockets or named FIFOs (`mkfifo`)
- OS kernel page cache coherence across hosts
- Strict POSIX byte-range `fcntl` locking or full POSIX test-suite compliance over object storage

Cloud-MCPFS provides **Linux-inspired, strongly consistent, versioned cloud filesystem semantics** tailored for autonomous AI agents and multi-agent workspaces.

# Cloud-MCPFS Runtime, Search & Concurrency Reference

## Resource-Aware 4-Layer Search

Cloud-MCPFS executes layers in parallel with explicit resource bounds:

- `L0:cwd` — Current working directory proximity boost (SQLite DO)
- `L1:tree` — Metadata/path/glob/extension/size filtering (SQLite DO)
- `L2:d1-fts5` — Global BM25 full-text search (Cloudflare D1 FTS5 or local SQLite FTS5), verified against authoritative VFS permissions and live paths
- `L3:r2-deep` — Bounded-concurrency content scan over inline + R2 CAS files, guarded by `deadlineMs`, `maxScanBytes`, and `maxStorageRequests`

### Search Modes

| Mode | Layers Run | Best For |
| --- | --- | --- |
| `quick` | `L0` + `L1` | Fast filename, glob, or metadata lookup (0 R2 reads) |
| `balanced` | `L0` + `L1` + `L2` | Standard agent discovery using D1 FTS5 BM25 |
| `deep` | `L0` + `L1` + `L2` + bounded `L3` | Unindexed blobs, exact substring fallback |
| `adaptive` | `L0` + `L1` + `L2` (+ `L3` only if sparse) | Default general-purpose search |

Always inspect `result.complete`, `result.budgetExceeded`, and `result.usage` (`filesScanned`, `bytesScanned`, `storageRequests`).

## Multi-Agent Concurrency & CoW Isolation

- **Parallel swarm pattern:** Spawn one O(1) branch per agent (`fs_fork` takes ~0.026 ms locally / ~83 ms live edge with ~96% storage dedup).
- **Shared-branch editing:** Pass `expectedVersion` + `idempotencyKey` on edits, or coordinate critical sections with advisory `flock`.
- **Merging:** Preview changes with `fs_diff`, then run `fs_merge` (`strategy: "abort"` reports structured 3-way conflicts without data loss).

## Disposable Compute Lifecycle (Optional Pillar 4–6 Pattern)

When pairing Cloud-MCPFS with an external `ComputeProvider` (e.g. Cloudflare Sandbox, Docker, Kubernetes):
1. Acquire a bounded resource lease with heartbeat & fencing token.
2. Hydrate only the target workspace paths/branch into the temporary container.
3. Run build/test/analysis commands inside the container.
4. Sync outputs back to Cloud-MCPFS, verify SHA-256 digests (`fs_checksum`), and commit a checkpoint (`fs_snapshot`).
5. Destroy the compute environment immediately — the workspace, memory, and snapshots remain permanent at object-storage cost.

# Cloud MCPFS — System Design & Architecture

> **Agents are ephemeral. Their filesystems and memories shouldn't be.**

Cloud MCPFS (`mcpfs`) is an open-source, zero-hardcoding, **Linux/POSIX-modeled distributed virtual filesystem** designed natively for AI agents on top of **Cloudflare Workers, SQLite Durable Objects, Cloudflare D1 (FTS5), and Cloudflare R2 / S3**.

---

## 1. The Core Problem

Object stores like S3 and R2 provide strong consistency, zero egress (on R2), and massive durability, but they are **not filesystems**:

| Need | Raw R2 / S3 Object Store | Cloud MCPFS |
| --- | --- | --- |
| Directory listing & `stat` | `ListObjectsV2` prefix scan | Indexed SQLite inode + dentry tables in Durable Objects |
| Atomic `rename` / `mv` | Non-atomic `CopyObject` + `DeleteObject` | Single atomic SQLite transaction (`O(1)`) |
| Small file reads/writes (1–16 KiB) | Full object-store round trip per op | Inline BLOB in Durable Object SQLite (`0` R2 hops) |
| Mid-file edits on large files | Re-upload 100% of the object | FastCDC chunking — uploads only the 1–2 changed chunks |
| Spawning 100 parallel agents | Duplicate 100x storage (`10 GB` for 100 × 100 MB) | `O(1)` Copy-on-Write branch fork (`1` SQLite INSERT, `~89%+` dedup) |
| Agent mistake recovery | Manual backups or permanent data loss | `O(1)` immutable snapshots + instant `restore()` |
| Cross-file & memory search | Download every object to search | 4-layer parallel search (`L0:cwd` + `L1:tree` + `L2:D1 FTS5` + `L3:R2`) |

---

## 2. Three-Tier Storage Architecture

```
                         AI Agents & Tools
      MCP (/mcp) · OpenAI/Anthropic/Vercel/LangChain · SDK · CLI · Linux FUSE3
                                 │
                                 ▼
              ┌─────────────────────────────────────┐
              │   Cloudflare Worker API Gateway     │
              │  Auth · Tenant Isolation · Routing  │
              │  Direct Immutable Blob Edge Stream  │
              └──────────┬───────────────┬──────────┘
                         │               │ (immutable GET /v1/blobs/:hash)
                         ▼               ▼
    ┌─────────────────────────────────┐  ┌─────────────────────────────┐
    │ Durable Object (McpfsWorkspace) │  │    Cloudflare R2 / S3 CAS   │
    │ ─────────────────────────────── │  │ tenants/{t}/ws/{w}/blobs/…  │
    │ • Linux VFS (inodes, dentries)  │─▶│  • FastCDC chunks (32-256K) │
    │ • Overlay CoW branches & snaps  │  │  • Conditional onlyIfAbsent │
    │ • Inline files (<= 16 KiB)      │  │  • Edge-cached 1yr immutable│
    │ • Hot chunk LRU cache           │  │  • Deferred mark-sweep GC   │
    │ • Optimistic locks + flock      │  └─────────────────────────────┘
    │ • Per-agent RBAC & audit log    │
    │ • Hibernatable WS inotify watch │
    └────────────────┬────────────────┘
                     │ (async text sync)
                     ▼
    ┌─────────────────────────────────┐
    │   Cloudflare D1 (Optional FTS5) │
    │ • Global BM25 full-text index   │
    │ • Workspace + branch scoped     │
    │ • Sub-10ms L2 search in parallel│
    └─────────────────────────────────┘
```

### Why Separate Metadata, Search Index, and Blobs?

1. **Hot Path (Durable Object SQLite):** One Durable Object per workspace serializes every metadata mutation cleanly inside a single SQLite engine — **zero distributed locks, zero split-brain**. Small source files, configs, and Markdown memory notes (`<= inlineThresholdBytes`, configurable, default 16 KiB) live directly inside SQLite, eliminating R2 round trips altogether.
2. **Search Path (Cloudflare D1 FTS5 — optional plug-in):** Text files automatically sync to a D1 FTS5 table (`mcpfs_files_fts`), enabling ranked BM25 full-text queries across large repositories and agent memory tiers without downloading files from R2. If D1 is not attached, `LinuxVfsEngine` seamlessly falls back to parallel bounded-concurrency scanning.
3. **Bulk Durable Path (Cloudflare R2 / S3 CAS):** Files above the inline threshold are split using **FastCDC** (Gear-hash content-defined chunking, configurable min/avg/max sizes, default 32/64/256 KiB). Every chunk is SHA-256 hashed and uploaded to `tenants/{tenantId}/ws/{workspaceId}/blobs/{sha256}` (or `tenants/{tenantId}/blobs/{sha256}` with `BLOB_SCOPE=tenant`) using conditional writes (`onlyIf: { etagDoesNotMatch: "*" }`).

---

## 3. How O(1) Copy-on-Write Branching & Snapshots Work

Traditional databases copy every row on branch creation (`O(N)`). Cloud MCPFS borrows directly from **Linux `overlayfs`** and **MVCC**:

- Every write inside a workspace increments a strictly monotonic sequence number `seq`.
- `inode_revs(branch_id, ino, seq)` and `dentry_revs(branch_id, parent_ino, name, seq)` append immutable revision rows (deletes append `deleted = 1` tombstones).
- A **fork** creates **one row** in `branches(name, parent_id, base_seq, head_seq)`:
  - Parent mutations after `base_seq` get higher `seq` values and **never bleed** into the child branch.
  - Child mutations write only into the child's `branch_id` overlay, leaving `main` completely untouched.
  - Forking a 100,000-file workspace takes **1 SQLite INSERT (`~0.02 ms`)** and **0 copied blobs**.
- A **snapshot** creates **one row** in `snapshots(name, branch_id, seq)` (`~0.01 ms`).
- **Rollback (`restore`)** deletes overlay rows on that branch with `seq > snap.seq` in one atomic SQLite transaction.
- **3-Way Merge (`merge`)** finds the lowest common ancestor `(lcaBranch, lcaSeq)` along the branch chain, diffs paths mutated in `source` vs `target`, fast-applies non-overlapping edits, and reports structured `MergeConflict[]` rather than silently overwriting competing agent changes.

---

## 4. Layer-by-Layer Parallel Search (`vfs.search`)

When an agent calls `fs_search(query, { cwd })` or `memory_recall(query)`, Cloud MCPFS executes layers **in parallel** using `Promise.all` and merges candidates by proximity + relevance:

1. **`L0:cwd` (Active Directory Focus):** Boosts files inside the agent's current working directory or active memory tier.
2. **`L1:tree` (Metadata & Path Match):** Scans indexed dentry paths and filenames directly in DO SQLite.
3. **`L2:d1-fts5` (Global BM25 Full-Text Index):** Queries Cloudflare D1 `mcpfs_files_fts` (or local `LocalSqliteFtsAdapter`) concurrently with L0 and L1.
4. **`L3:r2-deep` (Bounded Parallel R2 Content Scan):** Only runs when `deepScan: true`, no FTS index is attached, or top hits are sparse — reads candidate files from inline SQLite / R2 CAS via a bounded concurrency pool (`maxSearchConcurrency`, default 8).

---

## 5. Crash Safety, Concurrency & Security

- **Blob-First Ordering (No 2PC):** Missing FastCDC chunks are uploaded to R2 *before* the single atomic SQLite metadata transaction commits. If the network drops mid-upload, zero dangling metadata exists; retries skip already-uploaded chunks via conditional `onlyIfAbsent` writes; orphaned blobs are swept by `gc({ gracePeriodMs })` once older than the grace window.
- **Optimistic Concurrency & POSIX `flock`:** Every inode carries a monotonic `version`. Passing `expectedVersion` returns `EAGAIN` (HTTP `409`) on concurrent modification — guaranteeing zero lost updates across parallel agents. Advisory `flock("shared" | "exclusive")` with TTL leases supports multi-step critical sections.
- **Workspace-Scoped Chunks:** By default chunks live under `{blobKeyPrefix}/{tenantId}/ws/{workspaceId}/blobs/{sha256}`, so gc in one workspace can only delete chunks that workspace owns, and deduplication never leaks content existence across tenants or workspaces. `BLOB_SCOPE=tenant` keeps the older shared layout `{blobKeyPrefix}/{tenantId}/blobs/{sha256}` (dedup across a tenant's workspaces); in that mode gc unregisters garbage chunks but never deletes the shared objects. Reads always use the key recorded in the `blobs` table, so data written under either layout stays readable.
- **Per-Agent RBAC & Audit:** Every operation validates `ActorContext` (`scopes`, `allowedPrefixes`, `allowedBranches`), raising POSIX `EACCES` on violation and logging every mutation to `audit_log`.

---

## 6. Zero Hardcoding Reference

Every operational parameter is configurable via `VfsOptions.config` (library) or Worker environment variables:

| Config Key (`McpfsConfig`) | Worker Env Var | Default | Purpose |
| --- | --- | --- | --- |
| `defaultBranch` | `DEFAULT_BRANCH` | `"main"` | Root branch name |
| `tenantId` | `DEFAULT_TENANT` | `"default"` | Tenant dedup isolation scope |
| `blobKeyPrefix` | `BLOB_KEY_PREFIX` | `"tenants"` | R2/S3 object key prefix |
| `blobScope` | `BLOB_SCOPE` | `"workspace"` | `workspace`: chunks per workspace, gc deletes its own. `tenant`: chunks shared by a tenant's workspaces, gc never deletes objects |
| `maxForkDepth` | `MAX_FORK_DEPTH` | `256` | Most forks in one ancestry line; a deeper fork fails with `EMLINK` |
| `inlineThresholdBytes` | `INLINE_THRESHOLD_BYTES` | `16384` | Inline SQLite vs FastCDC R2 cutoff |
| `cdcMinSize` / `cdcAvgSize` / `cdcMaxSize` | `CDC_MIN_BYTES` / `CDC_AVG_BYTES` / `CDC_MAX_BYTES` | `32K` / `64K` / `256K` | FastCDC chunk bounds |
| `hotCacheMaxBytes` | `HOT_CACHE_BYTES` | `8388608` | In-isolate LRU cache budget |
| `maxSearchConcurrency` | `SEARCH_CONCURRENCY` | `8` | Parallel R2/file scan worker pool |
| `memory.rootDir` | `MEMORY_ROOT_DIR` | `"/memory"` | Agent memory root directory |

### API keys and tenants (Worker and `mcpfs serve`)

Every route except `/health` needs a key, sent as `Authorization: Bearer <key>` or `x-api-key`. The key decides who the caller is; request headers can't widen it.

| Env Var | Purpose |
| --- | --- |
| `MCPFS_API_KEYS` | Named keys. Compact: `ci:read+write:<secret>, viewer:read:<secret>`. JSON array form adds `allowedPrefixes`, `allowedBranches` and `tenant` (`"*"` lets the key pick a tenant with `x-mcpfs-tenant`). Set it with `wrangler secret put`. |
| `MCPFS_API_KEY` | One key with every scope, named `default`. |
| `MCPFS_INSECURE_NO_AUTH` | `1` runs without keys. For local `wrangler dev` only; the Worker answers `503` without keys otherwise, and `mcpfs serve` refuses to listen beyond loopback. |
| `MCPFS_CORS_ORIGINS` | Comma-separated allowed origins; unset or `*` allows any origin. |

The actor is named after the key (`x-mcpfs-agent` only adds a label, as `key/label`), so the audit log and file locks can't be spoofed. A key without `tenant` uses `DEFAULT_TENANT`. `?key=` is accepted only on WebSocket `/watch` upgrades, where browsers can't send headers.

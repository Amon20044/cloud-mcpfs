# Cloud-MCPFS Top-Level Architecture

> **Core architectural thesis:** *The agent is permanent. Its workspace and memory are permanent. Its computer is temporary.*

![Cloud-MCPFS Top-Level Architecture](../assets/architecture-top-level.png)

---

## 1. Six Modular, Independently Usable Systems

Cloud-MCPFS is designed as six clean layers. A developer who only needs a fast, Linux-modeled cloud filesystem over R2/S3 never has to deploy a sandbox, queue, vector database, or scheduler.

| Layer | System | Status | Responsibility |
| :-: | --- | --- | --- |
| **01** | **Cloud File System** | **Production** | POSIX-modeled inodes, dentries, symlinks, hardlinks, surgical line/patch edits, `idempotencyKey`, `expectedVersion`, versions, reversible trash, xattrs, FUSE3 |
| **02** | **Cloud Memory** | **Production** | 4-tier `AgentMemory` (`working`, `episodic`, `semantic`, `procedural`), xattr provenance (`supersede`), session CoW forks, O(1) rollback |
| **03** | **Cloud Workspace** | **Production** | Sharded SQLite Durable Object per workspace, O(1) CoW `fork`, named `snapshot`, `restore`, `diff`, 3-way `merge`, Hibernatable WS `inotify`, deferred GC |
| **04** | **Cloud Computer** | **Contract / Optional** | Provider-agnostic `ComputeProvider` interface (Cloudflare Sandbox, Docker, K8s, GPU) with 9-step verified checkpoint-before-destroy lifecycle |
| **05** | **Cloud Knowledge** | **Contract / Optional** | Provider-agnostic `SourceConnector` interface for resumable bulk ingestion, extraction workers, and provenance manifests |
| **06** | **Cloud Agent Runtime** | **Contract / Optional** | `DurableJobSpec` & `ResourceLease` contracts for 24×7 scheduled/event-driven agents using fenced leases and on-demand compute |

See [CAPABILITY-MATRIX.md](./CAPABILITY-MATRIX.md) for the full Phase 00 audit of every operation and explicit non-claims.

---

## 2. End-to-End Request & Storage Topology

```mermaid
flowchart TB
  subgraph Clients["AI Agents, Frameworks & Humans"]
    MCP["MCP Clients (Claude / Cursor / T3)"]
    ADAPT["Framework Adapters (OpenAI · Anthropic · Vercel AI · LangChain)"]
    CLI["CLI · Node fs.promises · Linux FUSE3"]
  end

  subgraph Edge["Cloudflare Worker API Gateway (@mcpfs/worker)"]
    AUTH["Bearer Auth + RBAC ActorContext (scopes · prefixes · branches)"]
    ROUTER["REST /v1/ws/:ws/* · Streamable HTTP /mcp · WS /watch · Edge Cache /v1/blobs/:hash"]
  end

  subgraph Core["Sharded Workspace Durable Object (SQLite + LinuxVfsEngine)"]
    VFS["Overlay MVCC VFS (branches · inode_revs · dentry_revs · xattrs · trash · locks · idempotency)"]
    INLINE["Inline Hot Tier (files <= 16 KiB -> 0 R2 hops)"]
    LRU["Bounded Isolate Chunk LRU (default 8 MiB)"]
    WS["Hibernatable WebSocket inotify Fan-out"]
  end

  subgraph Storage["Durable Global Storage & Search Tiers"]
    R2["Cloudflare R2 / S3 CAS (FastCDC Gear-hash 32K/64K/256K SHA-256 chunks)"]
    D1["Cloudflare D1 FTS5 (Optional Global BM25 Index)"]
  end

  subgraph Optional["Optional Pillars 4–6 (Extension Contracts)"]
    COMP["ComputeProvider (Sandbox · Docker · K8s · GPU)"]
    ING["SourceConnector + Queues (Bulk Ingestion)"]
    RT["Durable Jobs · Cron · Fenced Leases"]
  end

  Clients --> AUTH --> ROUTER
  ROUTER --> VFS
  ROUTER -. "Direct immutable blob read" .-> R2
  VFS --> INLINE
  VFS --> LRU
  VFS --> WS
  VFS -- "onlyIfAbsent SHA-256 chunks (>16 KiB)" --> R2
  VFS -- "Best-effort text upsert/delete" --> D1
  RT -. "Acquire lease -> hydrate -> checkpoint -> destroy" .-> COMP
  COMP -. "Verified checkpoints" .-> ROUTER
  ING -. "Streaming raw + extracted files" .-> ROUTER
```

---

## 3. Why Stable Node-Based Storage Beats Path-Based Object Storage

Raw S3 / R2 object stores map logical paths directly to object keys (`project-a/src/file-1.ts` ... `file-100000.ts`). Renaming `project-a` forces 100,000 remote copies and 100,000 deletes.

Cloud-MCPFS strictly separates **logical directory paths** from **immutable physical content**:

```mermaid
flowchart LR
  subgraph Meta["SQLite Durable Object (Authoritative Metadata)"]
    D1["dentry: / -> project-a (ino 12)"]
    D2["dentry: ino 12 -> src (ino 18)"]
    D3["dentry: ino 18 -> app.ts (ino 44, v7)"]
    M1["file_manifests: sha256(file) -> [chunk_a, chunk_b, chunk_c]"]
    D1 --> D2 --> D3 --> M1
  end

  subgraph CAS["Cloudflare R2 / S3 (Immutable Content-Addressable Blobs)"]
    B1["tenants/{tenant}/ws/{ws}/blobs/{chunk_a}"]
    B2["tenants/{tenant}/ws/{ws}/blobs/{chunk_b}"]
    B3["tenants/{tenant}/ws/{ws}/blobs/{chunk_c}"]
  end

  M1 --> B1
  M1 --> B2
  M1 --> B3
```

**Consequences measured in production:**
- **Atomic directory rename (`mv`):** Updates 2 rows in `dentry_revs` inside 1 SQLite transaction (`88.2 ms` live edge vs `1,164.1 ms` raw R2 copy+delete — **13.20× faster**, even for 100,000 nested files!).
- **Small files (`<= 16 KiB`):** Stored inline in `inode_revs.inline_data` with **0 R2 round-trips** (`5.96×` faster writes, `2.35×` faster reads).
- **Large file edits (FastCDC):** Inserting 128 B in the middle of a 2 MiB file shifts only 1 content-defined chunk — **93.14% bandwidth saved**.
- **O(1) CoW Forking & Snapshots:** A branch fork writes 1 row `(parent_id, base_seq)` in `branches` (`0.026 ms` local / `83.4 ms` live edge, **89–96% storage saved** across 25–100 agents).
- **Per-file history & reversible trash:** Immutable `inode_revs` enables instant `list_versions` / `restore_version`, while `trash` unlinks only the dentry and keeps the inode pinned against deferred GC.

---

## 4. Resource-Aware 4-Layer Parallel Search

Instead of forcing an external vector database or scanning every R2 object blindly, Cloud-MCPFS searches like a systems engineer using 4 parallel layers with explicit resource budgets:

```mermaid
flowchart LR
  Q["fs_search(query, mode, cwd, filters, budgets)"] --> P{"Parallel Coordinator"}
  P --> L0["L0:cwd (SQLite DO)\nActive directory proximity boost"]
  P --> L1["L1:tree (SQLite DO)\nPath / glob / extension / size filter"]
  P --> L2["L2:d1-fts5 (D1 BM25)\nFull-text index verified against VFS ACLs"]
  P --> L3["L3:r2-deep (Bounded CAS Scan)\nGuarded by deadlineMs · maxScanBytes · maxStorageRequests"]
  L0 & L1 & L2 & L3 --> R["Merged Ranked Hits + { complete, truncated, budgetExceeded, usage }"]
```

| Mode | Layers Executed | Typical Latency | Use When |
| --- | --- | --- | --- |
| `quick` | `L0` + `L1` | Sub-millisecond (DO) | Finding files by name, glob, extension, or directory |
| `balanced` | `L0` + `L1` + `L2` | ~7 ms server / ~109 ms edge | Standard agent semantic/keyword lookup via D1 FTS5 |
| `deep` | `L0` + `L1` + `L2` + bounded `L3` | Budget-capped | Searching unindexed blobs or verifying exact content |
| `adaptive` | `L0` + `L1` + `L2` (+ `L3` only if sparse) | Best of both | Default general-purpose mode |

---

## 5. Single Canonical Tool Registry (Zero Adapter Duplication)

Every one of the **56 canonical operations** is defined once in `packages/core/src/mcp.ts` with shared JSON Schemas and POSIX error handling. All 5 framework integrations are thin, zero-dependency projections over that single registry:

```
              Canonical Registry (56 Tools in @mcpfs/core)
                     Shared JSON Schema + RBAC + CAS
                                   │
       ┌───────────┬───────────┬───┴───┬───────────┬───────────┐
       ▼           ▼           ▼       ▼           ▼           ▼
    OpenAI     Anthropic   Vercel AI  LangChain  Streamable  REST / CLI
   DeepSeek      Claude       SDK     LangGraph  HTTP /mcp   Node FUSE3
```

---

## 6. Disposable Compute Lifecycle (Optional Pillar 4–6 Pattern)

When an agent works 24×7 (for example, waking every 15 minutes for 30 seconds of build/test execution), separating storage from compute eliminates ~96.7% of idle container uptime:

```mermaid
sequenceDiagram
  participant Sched as Durable Schedule / Event
  participant FS as Cloud-MCPFS (Permanent)
  participant Comp as Temporary ComputeProvider

  Sched->>FS: 1. Read task state + working memory (0 containers)
  Note over Sched,FS: If only search/editing/reasoning is needed, compute is NEVER started!
  Sched->>Comp: 2. Acquire fenced lease + hydrate target branch/paths
  Comp->>Comp: 3. Run tests / build / analysis (e.g. 30s)
  Comp->>FS: 4. Upload modified files + verify SHA-256 checksums
  Comp->>FS: 5. Commit verified O(1) snapshot checkpoint
  Sched->>Comp: 6. Destroy container & verify termination
  Note over FS: Workspace, versions, memory & audit trail persist permanently in R2 + DO
```

If step 4 or 5 fails, the runtime retains error telemetry and reports uncommitted state rather than silently discarding work.

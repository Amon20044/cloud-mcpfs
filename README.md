<p align="center">
  <img src="./assets/hero-banner.png" alt="Cloud-MCPFS — Permanent storage. Disposable compute." width="100%" />
</p>

<p align="center">
  <a href="https://github.com/Amon20044/cloud-mcpfs/actions/workflows/ci.yml"><img src="https://github.com/Amon20044/cloud-mcpfs/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" /></a>
  <a href="./.env.example"><img src="https://img.shields.io/badge/Self--Hosted-BYO%20R2%2FS3%20%2B%20SQLite-f97316.svg" alt="Self-Hosted BYO R2/S3 + SQLite" /></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-2025--03--26-2563eb.svg" alt="MCP 2025-03-26" /></a>
  <a href="./docs/CAPABILITY-MATRIX.md"><img src="https://img.shields.io/badge/Tools-56%20Canonical-10b981.svg" alt="56 Canonical Tools" /></a>
  <a href="./skills/cloud-mcpfs/SKILL.md"><img src="https://img.shields.io/badge/Agent%20Skill-SKILL.md-8b5cf6.svg" alt="Agent Skill Included" /></a>
</p>

# Cloud-MCPFS (`cloud-mcpfs`)

**Permanent storage. Disposable compute.**

A persistent, Linux/POSIX-modeled cloud filesystem, resource-aware 4-layer search engine, 4-tier `AgentMemory`, and O(1) Copy-on-Write workspace engine for autonomous AI agents on **Cloudflare Workers, SQLite Durable Objects, D1 (FTS5), and R2 / S3** — with **zero hardcoded defaults** and **zero framework lock-in**.

> *The agent is permanent. Its workspace and memory are permanent. Its computer is temporary.*

> **How does `cloud-mcpfs` relate to OpenAI's `mcpfs`?**
> OpenAI's `mcpfs` maps existing MCP servers onto a read-only local Linux filesystem so bash agents can call MCP tools like shell scripts. **`cloud-mcpfs` goes the other direction**: it is the persistent, writable, versioned cloud Linux filesystem and AI Agent Drive itself (backed by SQLite Durable Objects, D1 FTS5, and FastCDC R2/S3), exposing full file CRUD, surgical edits, O(1) CoW branches, and 4-tier AgentMemory over MCP, REST, SDKs, and FUSE3 so any disposable serverless sandbox can selectively pull only the workspace files and folders it needs.

---

## Top-Level Architecture

Cloud-MCPFS separates logical POSIX paths from immutable content-addressed R2/S3 chunks, so directory renames, CoW forks, snapshots, and small-file I/O happen inside SQLite Durable Objects in milliseconds without touching object storage.

<p align="center">
  <img src="./assets/architecture-top-level.png" alt="Cloud-MCPFS Top-Level Architecture" width="100%" />
</p>

### Six Modular, Independently Usable Systems

| # | System | Status | Capabilities |
| :-: | --- | --- | --- |
| **01** | **Cloud File System** | **Production** | Stable-node POSIX VFS (`inodes`/`dentries`/symlinks/hardlinks), inline `<=16 KiB` + FastCDC R2 CAS, **56 canonical tools**, surgical line & unified-diff editing (`preview_patch`/`apply_patch`), `idempotencyKey`, `expectedVersion` CAS, per-file version history, reversible trash, branch-scoped xattrs, session-isolated `SessionNavigator`, Python FUSE3 mount |
| **02** | **Cloud Memory** | **Production** | 4-tier `AgentMemory` (`working`, `episodic`, `semantic`, `procedural`), 4-layer parallel recall, `list`, `update`, `supersede` (xattr provenance), session CoW forks & O(1) rollback — no vector DB required |
| **03** | **Cloud Workspace** | **Production** | Sharded SQLite Durable Object per workspace, O(1) CoW `fork`, named `snapshot`, instant `restore`, `diff`, conflict-checked 3-way `merge`, Hibernatable WS `inotify`, RBAC, audit log, grace-period GC |
| **04** | **Cloud Computer** | **Contract / Roadmap** | Typed `ComputeProvider` interface (`@mcpfs/core`) for optional temporary Sandbox / Docker / K8s / GPU compute attached to permanent workspaces |
| **05** | **Cloud Knowledge** | **Contract / Roadmap** | Typed `SourceConnector` & `SourceProvenance` contracts for optional bulk resumable ingestion pipelines |
| **06** | **Cloud Agent Runtime** | **Contract / Roadmap** | Typed `DurableJobSpec` & fenced `ResourceLease` contracts for 24×7 scheduled/event-driven agents |

See [docs/CAPABILITY-MATRIX.md](./docs/CAPABILITY-MATRIX.md) for the honest Phase 00 audit (including explicit non-claims such as kernel `mmap`, Unix sockets, and block devices) and [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for Mermaid deep-dives.

---

## Workspace & Memory Experience

<p align="center">
  <img src="./assets/mockup-workspace-console.png" alt="Cloud-MCPFS Workspace and Memory Console Mockup" width="100%" />
</p>

---

## Production Use Cases

<p align="center">
  <img src="./assets/mockup-use-cases.png" alt="Cloud-MCPFS Production Agent Use Cases" width="100%" />
</p>

Explore full walkthroughs and code recipes in [docs/USE-CASES.md](./docs/USE-CASES.md):
1. **Multi-Agent Coding Swarms:** Spawn 25–100 parallel CoW forks (`0.026 ms` local / `83.4 ms` live edge, **96.15% storage saved**) and merge cleanly with 3-way conflict detection.
2. **24×7 Research & Monitoring Agents:** Keep workspaces and memory permanent while acquiring compute only during active bursts (30 s every 15 min = **48 min/day vs 1,440 min/day**, up to **96.7% compute time reduction**).
3. **Cross-Framework Persistent Brain:** Share one diffable, rollback-safe Markdown memory filesystem across Claude, OpenAI / DeepSeek, Vercel AI SDK, LangGraph, and MCP clients.
4. **Resource-Bounded Corpus Search:** Parallel `L0:cwd` + `L1:tree` + `L2:D1 FTS5` + budget-capped `L3:R2` (`quick` / `balanced` / `deep` / `adaptive`) with `extensions`, `exclude`, `maxScanBytes`, `deadlineMs`, and `usage` telemetry.
5. **Human + AI Collaborative Workspaces:** Mount any branch locally via Linux FUSE3 (`/mnt/mcpfs`) while remote agents co-edit over Streamable HTTP `/mcp` with `flock`, `inotify`, and reversible `trash`.

---

## Real Measured Production Benchmarks

All numbers below are real measured runs (zero synthetic estimates). See full methodology and raw JSON in [BENCHMARKS.md](./BENCHMARKS.md).

<p align="center">
  <img src="./assets/benchmarks-live.png" alt="Cloud-MCPFS Live Cloudflare Edge vs Raw R2 S3 Benchmarks" width="100%" />
</p>

| Operation | Cloud-MCPFS p50 | Raw R2 S3 p50 | Speedup | Why |
| --- | ---: | ---: | ---: | --- |
| Atomic `rename` (`mv`) | **88.2 ms** | 1,164.1 ms | **13.20×** | Single SQLite metadata tx vs R2 copy + delete |
| Write 4 KiB file | **94.9 ms** | 566.2 ms | **5.96×** | DO SQLite inline hot tier (0 R2 hops) |
| `stat` / `HEAD` metadata | **85.6 ms** | 302.2 ms | **3.53×** | Indexed SQLite inode lookup |
| Write 256 KiB (dedup hit) | **209.8 ms** | 562.8 ms | **2.68×** | 0 R2 PUTs via SHA-256 FastCDC CAS |
| Read 4 KiB file | **97.3 ms** | 228.4 ms | **2.35×** | Served directly from DO SQLite |
| Read 256 KiB (warm LRU) | **209.3 ms** | 270.8 ms | **1.29×** | Served from isolate hot chunk LRU |
| 4-Layer Search (DO + D1 FTS5) | **109.3 ms** | n/a | — | Parallel `L0` + `L1` + `L2:D1 BM25` (`7 ms` server) |
| Fork 2 MiB workspace (×25 agents) | **83.4 ms** | n/a | — | **96.15% storage saved** (`2 MiB` vs `52 MiB`) |
| MCP JSON-RPC `/mcp` (`fs_read`) | **80.4 ms** | n/a | — | Full Streamable HTTP MCP round-trip |

**Local `@mcpfs/core` Kernel:** O(1) CoW fork **0.026 ms p50** (`33,388 forks/s`, **89.18% storage saved** across 100 agents) · O(1) snapshot **0.014 ms p50** · FastCDC mid-file 128 B edit in 2 MiB = **93.14% bandwidth saved** (`1.86 ms`) · 50-agent concurrent CAS writes = **50/50 exact (`0 lost updates`)**.

---

## Packages & Agent Skill

| Path | Package | Purpose |
| --- | --- | --- |
| `packages/core` | `@mcpfs/core` | Zero-dependency Linux VFS engine, FastCDC CAS, SQLite/DO/R2/S3/D1 adapters, resource-aware 4-layer search, `AgentMemory`, `SessionNavigator`, 56-tool MCP JSON-RPC server, Pillars 4–6 extension contracts |
| `packages/worker` | `@mcpfs/worker` | Cloudflare Worker API gateway, sharded SQLite Durable Object (`McpfsWorkspace`), D1 FTS5 migration, Hibernatable WebSocket `inotify` watch |
| `packages/sdk` | `@mcpfs/sdk` | Typed HTTP client, Node `fs.promises` adapter, `RemoteAgentMemory`, and **OpenAI / Anthropic / Vercel AI / LangChain / MCP** zero-dep adapters |
| `packages/cli` | `@mcpfs/cli` | Linux CLI (`mcpfs ls`, `cat --lines X:Y`, `copy-lines`, `occurrences`, `search`, `fork`, `snapshot`, `merge`, `statfs`, `gc`) |
| `packages/fuse` | `mcpfs-fuse` | Python Linux FUSE3 mount bridge (`python mcpfs_fuse.py <url> /mnt/mcpfs`) |
| `skills/cloud-mcpfs` | Agent Skill | Standard `SKILL.md` + progressive `references/{filesystem,memory,runtime}.md` teaching agents surgical editing, budgeted search, memory provenance & safety |
| `benchmarks` | `benchmarks` | Reproducible local & live Cloudflare edge benchmark suite + HTML report generator |

---

## Quickstart (100% Self-Hosted, Bring Your Own R2 / S3 / SQLite)

Cloud-MCPFS is a **self-hosted library and MCP server** you plug directly into your own app, agent runtime, Docker container, or Cloudflare account. There is no hosted third-party server or vendor lock-in.

```bash
git clone https://github.com/Amon20044/cloud-mcpfs.git
cd cloud-mcpfs
cp .env.example .env   # add your own R2 / S3 credentials (or leave blank for local disk CAS)
pnpm install
pnpm build
pnpm check             # Typecheck + 9 test files (25 Vitest suites)
```

### 1. Plug Directly Into Any Node / TypeScript Agent (Zero Server Needed)

Uses built-in Node SQLite + SQLite FTS5 BM25 + your own R2 / S3 bucket (or local disk CAS if R2 env vars are unset):

```ts
import { createSelfHostedMcpfs, loadDotEnv } from "@mcpfs/sdk/node";

loadDotEnv(".env");
const drive = createSelfHostedMcpfs(); // auto-connects to your R2/S3 + local SQLite + FTS5

// Single 56-tool canonical registry -> drop into any framework:
const openai = drive.openAI({ branch: "main" });
const claude = drive.anthropic({ categories: ["read", "write", "search", "memory"] });
const vercel = drive.vercelAI({ readOnly: true });
const langchain = drive.langChain();

// Or call POSIX & CoW operations directly:
await drive.vfs.fork("main", "agent-01");
await drive.vfs.writeFile("/src/plan.md", "# Agent Drive\n", { branch: "agent-01", createParents: true });
const hits = await drive.vfs.search("Agent Drive", { mode: "balanced" });
```

### 2. Plug Into Claude Desktop, Cursor, or T3 Code (`mcpfs stdio` or `mcpfs serve`)

**Local MCP `stdio` (zero hosted server, reads `.env` for BYO R2 / S3):**
```json
{
  "mcpServers": {
    "cloud-mcpfs": {
      "command": "node",
      "args": ["/path/to/cloud-mcpfs/packages/cli/dist/index.js", "stdio"],
      "env": {
        "MCPFS_SQLITE_PATH": "./.mcpfs/workspace.db",
        "R2_S3_ENDPOINT": "https://<account-id>.r2.cloudflarestorage.com",
        "R2_BUCKET": "my-agent-drive",
        "R2_ACCESS_KEY_ID": "<your-key>",
        "R2_SECRET_ACCESS_KEY": "<your-secret>"
      }
    }
  }
}
```

**Or run your own Streamable HTTP `/mcp` server in Docker / VPS / localhost:**
```bash
node packages/cli/dist/index.js serve --port 8787
```

### 3. Optional: Deploy on Your Own Cloudflare Account (`packages/worker`)

If you want global edge execution with SQLite Durable Objects + D1 FTS5 + R2 on **your own** Cloudflare account, `packages/worker` is included as an optional deployment template:

```bash
npx wrangler r2 bucket create mcpfs
# Optional D1 FTS5:
# npx wrangler d1 create mcpfs-index
# npx wrangler d1 execute mcpfs-index --remote --file packages/worker/migrations/0001_mcpfs_d1_index.sql
pnpm --filter @mcpfs/worker deploy
npx wrangler secret put MCPFS_API_KEY --config packages/worker/wrangler.jsonc
```

---

## Documentation

- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — Top-level architecture, 6-pillar model, stable node storage, 4-layer search, and disposable compute lifecycle.
- [docs/USE-CASES.md](./docs/USE-CASES.md) — 6 production use cases with architectures and SDK code recipes.
- [docs/CAPABILITY-MATRIX.md](./docs/CAPABILITY-MATRIX.md) — Honest Phase 00 audit of implemented features, extension contracts, and explicit non-claims.
- [docs/SYSTEM-DESIGN.md](./docs/SYSTEM-DESIGN.md) — Deep dive into overlay MVCC, FastCDC, crash safety, and zero-hardcoding configuration.
- [docs/AGENT-MEMORY.md](./docs/AGENT-MEMORY.md) — Building a forkable, rollback-safe long-term memory brain on Linux FS semantics.
- [skills/cloud-mcpfs/SKILL.md](./skills/cloud-mcpfs/SKILL.md) — Agent Skill package with progressive references.
- [BENCHMARKS.md](./BENCHMARKS.md) — Raw local & live Cloudflare edge benchmark results.

## Glama MCP Listing

Explore Cloud-MCPFS on [Glama](https://glama.ai/mcp/servers/Amon20044/cloud-mcpfs) to browse all 56 tools, review the quality score, or test the server online with [MCP Inspector](https://glama.ai/mcp/inspector).

<a href="https://glama.ai/mcp/servers/Amon20044/cloud-mcpfs">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/Amon20044/cloud-mcpfs/badge" alt="Cloud-MCPFS MCP server" />
</a>

## License

MIT © 2026 Amon Sharma

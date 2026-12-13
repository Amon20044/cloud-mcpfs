# Cloud MCPFS (`cloud-mcpfs`)

[![CI](https://github.com/Amon20044/cloud-mcpfs/actions/workflows/ci.yml/badge.svg)](https://github.com/Amon20044/cloud-mcpfs/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![MCP 2025-03-26](https://img.shields.io/badge/MCP-2025--03--26-2563eb.svg)](https://modelcontextprotocol.io)

**Linux/POSIX-modeled, forkable, content-addressed distributed filesystem and persistent memory engine for AI agents on Cloudflare Workers, SQLite Durable Objects, D1 (FTS5), and R2 / S3.**

> *Agents are ephemeral. Their workspaces and memories shouldn't be.*

---

## Why Cloud MCPFS?

Raw object stores (S3 / R2) aren't POSIX filesystems: they lack indexed directories, atomic `rename`, small-file speed, surgical line editing, copy-on-write branching, and instant rollback. Cloud MCPFS layers an authentic **Linux VFS** over three specialized tiers with **zero hardcoded defaults**:

- **Durable Objects (SQLite):** Real POSIX inodes, dentries, hardlinks, symlinks (`ELOOP` protection), `chmod`/`chown`, atomic `rename`, `flock`, optimistic concurrency (`expectedVersion` -> `EAGAIN`), audit log, hot chunk LRU, and inline storage for small files (`<= 16 KiB`, configurable).
- **Cloudflare R2 / S3 (FastCDC CAS):** Files above the inline threshold split via **FastCDC** (Gear-hash content-defined chunking) into SHA-256 content-addressed chunks with conditional writes (`onlyIfAbsent`), tenant-scoped dedup, direct edge-cached reads, and deferred grace-period mark-and-sweep GC.
- **Cloudflare D1 (Optional FTS5):** Global BM25 full-text search synced automatically on writes, powering **4-layer parallel search** (`L0:cwd` + `L1:tree` + `L2:D1 FTS5` + `L3:bounded-parallel R2 deep scan`).
- **Git-Style `O(1)` Workspace Primitives:** Overlay-style `fork()` (`1` SQLite INSERT, zero copied blobs), `snapshot()`, instant `restore()`, `diff()`, and 3-way `merge()` with conflict reporting.
- **Complete Agent & Linux Power Toolkit (42 Tools):** `cat` (line X..Y + line numbers), `head`, `tail`, `wc`, `touch`, `edit`, `edit_lines`, `insert_lines`, `delete_lines`, `copy_lines` (line X..Y across files or branches), `search_occurrences` (`grep -n -C`), `replace_in_files` (with `dryRun`), `diff_files`, `du`, `batch_read`/`batch_write`, `fs_search`, plus 4-tier **Agent Long-Term Memory** (`episodic`, `semantic`, `procedural`, `working`).
- **Zero Framework Lock-In:** Native Streamable HTTP **MCP (`/mcp`)**, **REST API**, zero-dependency **TypeScript SDK** + Node `fs.promises` adapter, **OpenAI / Anthropic / Vercel AI / LangChain** tool-calling adapters, **CLI**, and **Linux FUSE3 mount bridge**.

---

## Live Production Benchmarks

All numbers below are real measured runs (zero synthetic estimates). See full tables, methodology, and raw JSON in [BENCHMARKS.md](./BENCHMARKS.md).

### Live Cloudflare Edge (`mcpfs-edge` DO SQLite + D1 FTS5 + R2) vs Direct Raw R2 S3

| Operation | Cloud MCPFS p50 | Raw R2 S3 p50 | Speedup | Highlight |
| --- | ---: | ---: | ---: | --- |
| Atomic `rename` (`mv`) | **88.2 ms** | 1,164.1 ms | **13.20×** | Single SQLite tx vs R2 copy+delete |
| Write 4 KiB file | **94.9 ms** | 566.2 ms | **5.96×** | DO SQLite inline (0 R2 hops) |
| `stat` / `HEAD` metadata | **85.6 ms** | 302.2 ms | **3.53×** | Indexed SQLite inode lookup |
| Write 256 KiB (dedup hit) | **209.8 ms** | 562.8 ms | **2.68×** | 0 R2 PUTs via SHA-256 CAS |
| Read 4 KiB file | **97.3 ms** | 228.4 ms | **2.35×** | Served straight from DO SQLite |
| Read 256 KiB (warm LRU) | **209.3 ms** | 270.8 ms | **1.29×** | Served from isolate chunk cache |
| 4-Layer Search (DO + D1 FTS5) | **109.3 ms** | n/a | — | Parallel `L0` + `L1` + `L2:D1 BM25` |
| Parallel `batchRead` (10 files) | **84.6 ms** | n/a | — | 1 HTTP call, parallel isolate reads |
| Fork 2 MiB workspace (×25 agents) | **83.4 ms** | n/a | — | **96.15% storage saved** (`2 MiB` vs `52 MiB`) |
| MCP JSON-RPC `/mcp` (`fs_read`) | **80.4 ms** | n/a | — | Full Streamable HTTP MCP round-trip |

### Local Linux VFS Engine (`@mcpfs/core`)

- **O(1) CoW Fork:** **0.026 ms p50** (`33,388 forks/s`) — 100 agents × 10 MiB workspace with 10% unique writes = **`109.33 MiB` physical vs `1,010.00 MiB` naive (`89.18% storage saved`)**.
- **O(1) Snapshot:** **0.014 ms p50** (`61,478 snapshots/s`).
- **FastCDC Mid-File Edit:** Inserting 128 B in the middle of a 2 MiB file uploads **1 chunk (`143.8 KiB`)** — **93.14% bandwidth saved** in **1.86 ms**.
- **Concurrency Safety:** 50 parallel agents hammering a single counter with optimistic `expectedVersion` → **50/50 exact (`0 lost updates`)**.

---

## Packages

| Package | Path | Purpose |
| --- | --- | --- |
| `@mcpfs/core` | `packages/core` | Zero-dependency Linux VFS engine, FastCDC, SQLite/DO/R2/S3/D1 adapters, 4-layer parallel search, AgentMemory, 42-tool MCP JSON-RPC server |
| `@mcpfs/worker` | `packages/worker` | Cloudflare Worker API gateway, SQLite Durable Object (`McpfsWorkspace`), D1 FTS5 migration, Hibernatable WebSocket `inotify` watch |
| `@mcpfs/sdk` | `packages/sdk` | Typed HTTP client, Node `fs.promises` adapter, `RemoteAgentMemory`, and **OpenAI / Anthropic / Vercel AI / LangChain / MCP** adapters |
| `@mcpfs/cli` | `packages/cli` | Linux CLI (`mcpfs ls`, `cat --lines X:Y`, `copy-lines`, `occurrences`, `search`, `fork`, `snapshot`, `merge`, `statfs`, `gc`) |
| `mcpfs-fuse` | `packages/fuse` | Python Linux FUSE3 mount bridge (`python mcpfs_fuse.py <url> /mnt/mcpfs`) |
| `benchmarks` | `benchmarks` | Reproducible local & live Cloudflare edge benchmark suite + HTML dashboard generator |

---

## Quickstart

```bash
pnpm install
pnpm build
pnpm check          # Typecheck + 18 POSIX/FastCDC/CoW/MCP/Memory/Adapter Vitest suites
pnpm bench:local    # Run Suite A local kernel benchmarks
```

### Deploy Your Own Cloudflare Edge Instance

```bash
# 1. Create your R2 bucket (and optional D1 database for global FTS5 search)
npx wrangler r2 bucket create mcpfs
# Optional D1 FTS5:
# npx wrangler d1 create mcpfs-index
# npx wrangler d1 execute mcpfs-index --remote --file packages/worker/migrations/0001_mcpfs_d1_index.sql

# 2. Deploy Worker + SQLite Durable Object
pnpm --filter @mcpfs/worker deploy

# 3. Set API key secret
npx wrangler secret put MCPFS_API_KEY --config packages/worker/wrangler.jsonc
```

### Drop Into Any AI Agent Framework (3 Lines)

```ts
import { McpfsClient, toOpenAITools, toAnthropicTools, toVercelAITools, toLangChainTools } from "@mcpfs/sdk";

const client = new McpfsClient({
  baseUrl: process.env.MCPFS_URL!,
  workspace: "agent-01",
  apiKey: process.env.MCPFS_API_KEY,
});

// Pick whichever framework you use:
const openai = toOpenAITools(client, { branch: "main" });
const claude = toAnthropicTools(client, { categories: ["read", "write", "search", "memory"] });
const vercel = toVercelAITools(client, { readOnly: true });
const langchain = toLangChainTools(client);
```

---

## Further Reading

- [docs/SYSTEM-DESIGN.md](./docs/SYSTEM-DESIGN.md) — Complete Linux VFS, overlay CoW branching, FastCDC, D1+R2 4-layer search, crash safety, and zero-hardcoding configuration guide.
- [docs/AGENT-MEMORY.md](./docs/AGENT-MEMORY.md) — How to turn Cloud MCPFS into a persistent, forkable, rollback-safe long-term memory brain for AI agents.
- [BENCHMARKS.md](./BENCHMARKS.md) — Full raw local and live Cloudflare edge benchmark tables.

## License

MIT © 2026 Amon Sharma

<p align="center">
  <img src="./assets/hero-banner.png" alt="Cloud-MCPFS — Permanent storage. Disposable compute." width="100%" />
</p>

<p align="center">
  <a href="https://github.com/Amon20044/cloud-mcpfs/actions/workflows/ci.yml"><img src="https://github.com/Amon20044/cloud-mcpfs/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" /></a>
  <a href="./.env.example"><img src="https://img.shields.io/badge/Self--Hosted-BYO%20R2%2FS3%20%2B%20SQLite-f97316.svg" alt="Self-Hosted BYO R2/S3 + SQLite" /></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-2025--03--26-2563eb.svg" alt="MCP 2025-03-26" /></a>
  <a href="./docs/CAPABILITY-MATRIX.md"><img src="https://img.shields.io/badge/Tools-67%20Canonical-10b981.svg" alt="67 Canonical Tools" /></a>
  <a href="./skills/cloud-mcpfs/SKILL.md"><img src="https://img.shields.io/badge/Agent%20Skill-SKILL.md-8b5cf6.svg" alt="Agent Skill Included" /></a>
</p>

# Cloud-MCPFS (`cloud-mcpfs`)

**Permanent storage. Disposable compute.**

A persistent, Linux/POSIX-modeled cloud filesystem, resource-aware 4-layer search engine, 4-tier `AgentMemory`, and O(1) Copy-on-Write workspace engine for autonomous AI agents. **Self-hosted**: your own SQLite and your own R2 / S3 bucket (or local disk), with an optional Cloudflare Worker template for your own account — **zero hardcoded defaults** and **zero framework lock-in**.

> *The agent is permanent. Its workspace and memory are permanent. Its computer is temporary.*

> **How does `cloud-mcpfs` relate to OpenAI's `mcpfs`?**
> OpenAI's `mcpfs` maps existing MCP servers onto a read-only local Linux filesystem so bash agents can call MCP tools like shell scripts. **`cloud-mcpfs` goes the other direction**: it is the persistent, writable, versioned cloud Linux filesystem and AI Agent Drive itself (SQLite metadata plus FastCDC content-addressed chunks in your own R2/S3 bucket or local disk), exposing full file CRUD, surgical edits, O(1) CoW branches, and 4-tier AgentMemory over MCP, SDKs, a CLI and FUSE3 so any disposable serverless sandbox can selectively pull only the workspace files and folders it needs.

---

## Top-Level Architecture

Cloud-MCPFS separates logical POSIX paths from immutable content-addressed R2/S3 chunks, so directory renames, CoW forks, snapshots, and small-file I/O happen inside SQLite in well under a millisecond locally, without touching object storage.

<p align="center">
  <img src="./assets/architecture-top-level.png" alt="Cloud-MCPFS Top-Level Architecture" width="100%" />
</p>

### Six Modular, Independently Usable Systems

| # | System | Status | Capabilities |
| :-: | --- | --- | --- |
| **01** | **Cloud File System** | **Beta** | Stable-node POSIX VFS (`inodes`/`dentries`/symlinks/hardlinks), inline `<=16 KiB` + FastCDC R2 CAS, **67 canonical tools**, surgical line & unified-diff editing (`preview_patch`/`apply_patch`), `idempotencyKey`, `expectedVersion` CAS, per-file version history, reversible trash, branch-scoped xattrs, session-isolated `SessionNavigator`, Python FUSE3 mount |
| **02** | **Cloud Memory** | **Beta** | 4-tier `AgentMemory` (`working`, `episodic`, `semantic`, `procedural`), 4-layer parallel recall, `list`, `update`, `supersede` (xattr provenance), session CoW forks & O(1) rollback — no vector DB required |
| **03** | **Cloud Workspace** | **Beta** | SQLite-backed workspace (a sharded Durable Object per workspace on the optional Worker template), O(1) CoW `fork`, named `snapshot`, instant `restore`, `diff`, conflict-checked 3-way `merge`, Hibernatable WS `inotify`, RBAC, audit log, grace-period GC |
| **04** | **Cloud Computer** | **Contract / Roadmap** | Typed `ComputeProvider` interface (`@cloud-mcpfs/core`) for optional temporary Sandbox / Docker / K8s / GPU compute attached to permanent workspaces |
| **05** | **Cloud Knowledge** | **Contract / Roadmap** | Typed `SourceConnector` & `SourceProvenance` contracts for optional bulk resumable ingestion pipelines |
| **06** | **Cloud Agent Runtime** | **Contract / Roadmap** | Typed `DurableJobSpec` & fenced `ResourceLease` contracts for 24×7 scheduled/event-driven agents |

"Beta" means implemented, tested and usable today, before a 1.0 API freeze; see [Status](#status) for the fixes still in review. See [docs/CAPABILITY-MATRIX.md](./docs/CAPABILITY-MATRIX.md) for the honest Phase 00 audit (including explicit non-claims such as kernel `mmap`, Unix sockets, and block devices) and [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for Mermaid deep-dives.

---

## Workspace & Memory Experience

<p align="center">
  <img src="./assets/mockup-workspace-console.png" alt="Cloud-MCPFS Workspace and Memory Console Mockup" width="100%" />
</p>

---

## What You Can Build

Each of these is a single runnable file in [`examples/`](./examples) (25 in all). They run offline: the ones that use a language model play a short script of the tool calls a model would make, and switch to a real model when you set `OPENAI_API_KEY` + `OPENAI_MODEL` or `ANTHROPIC_API_KEY` + `ANTHROPIC_MODEL`. CI runs every one of them on every pull request.

<p align="center">
  <img src="./assets/mockup-use-cases.png" alt="Cloud-MCPFS agent use cases" width="100%" />
</p>

| Use case | What the agent does | Example |
| --- | --- | --- |
| **Coding agent with review** | Works on its own branch, patches a file, renames a symbol across the repo, runs the tests from the branch, and merges only if `main` didn't move. | [23-coding-agent-patch](./examples/23-coding-agent-patch.ts) |
| **Personal AI assistant** | Keeps a todo list, a journal and long-term memory on disk. Every chat runs on its own session branch and is merged when the chat ends, so the next chat (a new process) still knows what the last one learned. | [21-personal-ai-agent](./examples/21-personal-ai-agent.ts) |
| **Multi-agent team** | Three agents run at once, each jailed to its own folder and branch; an editor merges their work and the audit log shows who changed what. | [22-multi-agent-sandbox](./examples/22-multi-agent-sandbox.ts) |
| **Knowledge base with citations** | Retrieves with the drive's own search (paths, SQLite FTS5, bounded deep scan) and answers citing `path:line`. No vector database. | [24-rag-knowledge-base](./examples/24-rag-knowledge-base.ts) |
| **Memory that outlives the chat** | A LangGraph agent stores what it learns as Markdown files and recalls it in a new conversation. | [17-langgraph-react-agent](./examples/17-langgraph-react-agent.ts) |
| **Safe code review** | A streaming reviewer that only gets read-only tools, so even a prompt-injected model can't change a file. | [15-vercel-ai-sdk-streaming](./examples/15-vercel-ai-sdk-streaming.ts) |
| **Workflow with retries** | A LangGraph `StateGraph` plans, writes, reviews and retries on one branch, with a snapshot to roll the whole run back. | [18-langgraph-workflow](./examples/18-langgraph-workflow.ts) |
| **Inbox and notes automation** | Sorts a folder of support emails (OpenAI SDK), or turns meeting notes into action items and remembered decisions (Anthropic SDK). | [19](./examples/19-openai-sdk-agent.ts), [20](./examples/20-anthropic-sdk-agent.ts) |

More background and architectures for each scenario: [docs/USE-CASES.md](./docs/USE-CASES.md).

---

## Benchmarks: Does It Scale to Millions of Small Files?

All numbers are real measured runs, local and reproducible with `pnpm bench:scale` (Node built-in SQLite, Apple M5, 512 B files, warm page cache, single writer). Methodology, p99s and raw JSON: [BENCHMARKS.md](./BENCHMARKS.md).

<p align="center">
  <img src="./assets/benchmarks-scale.png" alt="Cloud-MCPFS scale benchmark: 10K to 10M entries" width="100%" />
</p>

| Entries | `stat` p50 | read 512 B p50 | create p50 | `readdir` of a 1,000-entry dir p50 | Bytes / entry |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 | 0.067 ms | 0.063 ms | 0.18 ms | 11.7 ms | 1,103 |
| 100,000 | 0.076 ms | 0.077 ms | 0.20 ms | 12.5 ms | 1,106 |
| 1,000,000 | 0.69 ms | 0.48 ms | 0.32 ms | 18.9 ms | 1,112 |
| 10,000,000 (metadata only) | 0.48 ms | n/a | 0.98 ms | 849 ms for a **10,000**-entry dir | 184 (empty files) |

**What this shows, honestly:**
- **Lookups scale well.** Path resolution is one indexed B-tree probe per path component (verified with `EXPLAIN QUERY PLAN`), so `stat`, small reads and creates stay under 1 ms at 1M and 10M entries. It is not perfectly flat: `stat` is about 10x slower from 100K to 1M entries as the index outgrows the page cache.
- **Small files don't hit the object store.** Files up to 16 KiB live inline in SQLite, so 10M small files means 10M rows, not 10M bucket objects. Storage is about 1.1 KB per 512 B file once versioning and indexes are counted.
- **`readdir` is the known weak spot.** It grows with the size of one directory (not the whole table): roughly 12 to 19 ms per 1,000 entries, and 849 ms for 10,000. The planned fix is one query per directory plus a prepared-statement cache, plus revision compaction; indexes are created by the engine at bootstrap, so agents never manage indexes themselves.
- **Not measured yet:** write amplification across many versions (the overwrite growth counter in the harness is unreliable and is being fixed), cold-cache reads, and concurrent writers at scale. The 10M row is metadata only.

**Local `@cloud-mcpfs/core` kernel:** O(1) CoW fork **0.026 ms p50** (`33,388 forks/s`, **89.18% storage saved** across 100 agents) · O(1) snapshot **0.014 ms p50** · FastCDC mid-file 128 B edit in 2 MiB = **93.14% bandwidth saved** (`1.86 ms`) · 50-agent concurrent CAS writes = **50/50 exact (`0 lost updates`)**.

<details>
<summary>Reference run: the optional Cloudflare Worker template vs raw R2 (captured 2026-12-13)</summary>

Captured once against a Worker deployed from `packages/worker` (that instance has since been removed; Cloud-MCPFS is self-hosted, so this is a reference for people who deploy the optional template, not a hosted-service claim). Client in India, over HTTPS.

<p align="center">
  <img src="./assets/benchmarks-live.png" alt="Reference run: Cloudflare Worker template vs raw R2 S3" width="100%" />
</p>

| Operation | Template p50 | Raw R2 S3 p50 | Speedup | Why |
| --- | ---: | ---: | ---: | --- |
| Atomic `rename` (`mv`) | **88.2 ms** | 1,164.1 ms | **13.20×** | Single SQLite metadata tx vs R2 copy + delete |
| Write 4 KiB file | **94.9 ms** | 566.2 ms | **5.96×** | SQLite inline hot tier (0 R2 hops) |
| `stat` / `HEAD` metadata | **85.6 ms** | 302.2 ms | **3.53×** | Indexed SQLite inode lookup |
| Write 256 KiB (dedup hit) | **209.8 ms** | 562.8 ms | **2.68×** | 0 R2 PUTs via SHA-256 FastCDC CAS |
| Read 4 KiB file | **97.3 ms** | 228.4 ms | **2.35×** | Served directly from SQLite |
| Read 256 KiB (warm LRU) | **209.3 ms** | 270.8 ms | **1.29×** | Served from isolate hot chunk LRU |

The gap is mostly network round trips: the engine answers metadata from SQLite in one hop while raw R2 needs several requests. Self-hosted next to your own bucket, expect the local numbers above.

</details>

---

## Packages & Agent Skill

| Path | Package | Purpose |
| --- | --- | --- |
| `packages/core` | `@cloud-mcpfs/core` | Zero-dependency Linux VFS engine, FastCDC CAS, SQLite/DO/R2/S3/D1 adapters, resource-aware 4-layer search, `AgentMemory`, `SessionNavigator`, 67-tool MCP JSON-RPC server, Pillars 4–6 extension contracts |
| `packages/worker` | `@cloud-mcpfs/worker` (not published) | Deploy template: Cloudflare Worker API gateway, sharded SQLite Durable Object (`McpfsWorkspace`), D1 FTS5 migration, Hibernatable WebSocket `inotify` watch |
| `packages/sdk` | `@cloud-mcpfs/sdk` | Typed HTTP client, Node `fs.promises` adapter, `RemoteAgentMemory`, and **OpenAI / Anthropic / Vercel AI / LangChain / MCP** zero-dep adapters |
| `packages/cli` | `@cloud-mcpfs/cli` | `mcpfs stdio` and `mcpfs serve` (MCP servers over your own SQLite and bucket), plus file commands (`mcpfs ls`, `cat --lines X:Y`, `search`, `fork`, `merge`, ...) that talk to any Cloud MCPFS server over `/mcp` |
| `packages/fuse` | `mcpfs-fuse` | Python Linux FUSE3 mount bridge (`python mcpfs_fuse.py <url> /mnt/mcpfs`) |
| `skills/cloud-mcpfs` | Agent Skill | Standard `SKILL.md` + progressive `references/{filesystem,memory,runtime}.md` teaching agents surgical editing, budgeted search, memory provenance & safety |
| `examples` | | 25 runnable examples: the drive, MCP, the Worker client, Vercel AI SDK, LangChain, LangGraph, OpenAI and Anthropic SDKs, and end-to-end agents |
| `stress` | | Randomized stress tests: random operation sequences checked against a reference model, shrunk to a replayable trace on failure |
| `benchmarks` | `benchmarks` | Reproducible benchmark suite: `bench:local`, `bench:scale` (up to 10M entries), optional `bench:cloud`, plus report generator |

---

## Quickstart (Self-Hosted: Your SQLite, Your R2 / S3 or Local Disk)

Cloud-MCPFS is a library and an MCP server that you run yourself: inside your app or agent runtime, as a local MCP server, or on your own Cloudflare account. There is no hosted service.

```bash
git clone https://github.com/Amon20044/cloud-mcpfs.git
cd cloud-mcpfs
pnpm install
pnpm build
pnpm check             # typecheck + the Vitest suites

# then try the examples (Node 22.13+)
cd examples && pnpm install
pnpm start 01-quickstart.ts
pnpm all               # all 25
```

Storage settings are read from the environment (`cp .env.example .env`). With no bucket configured, chunks go to a local folder.

### Install from npm

`@cloud-mcpfs/core`, `@cloud-mcpfs/sdk` and `@cloud-mcpfs/cli` are set up for npm; the first release is not published yet, so until then use the source build above.

```bash
npm install @cloud-mcpfs/sdk            # client, adapters and the self-hosted drive (pulls in @cloud-mcpfs/core)
npx @cloud-mcpfs/cli serve --port 8787  # MCP server over your own SQLite file and bucket
npx @cloud-mcpfs/cli stdio              # MCP server for a host that starts it
```

Node 22 or later is required (the drive uses the built-in `node:sqlite`). The Worker in `packages/worker` is a template you deploy, not a package.

### 1. In Your Own Node / TypeScript Agent (No Server)

```ts
import { createSelfHostedMcpfs, loadDotEnv } from "@cloud-mcpfs/sdk/node";

loadDotEnv(".env");
const drive = createSelfHostedMcpfs(); // SQLite file + your R2/S3 bucket, or local disk

await drive.vfs.writeFile("/notes/plan.md", "# Plan\n", { createParents: true });
drive.vfs.fork("main", "agent-01");                       // O(1) copy-on-write branch
await drive.vfs.editFile("/notes/plan.md", "# Plan", "# Plan v2", { branch: "agent-01" });
const hits = await drive.vfs.search("plan", { mode: "balanced" });
await drive.memory.remember({ tier: "semantic", key: "user timezone", content: "Works from UTC+05:30." });
```

The same 67 tools, ready for each framework. Trim them with `include`, `categories` or `readOnly`, and pin them with `branch` + `lockBranch` and an `actor` (scopes, path prefixes, branches):

```ts
const tools = { readOnly: false, branch: "agent-01", lockBranch: true };

const openai = drive.openAI(tools);        // { tools, handleToolCall } for Chat Completions
const anthropic = drive.anthropic(tools);  // { tools, handleToolUse } for Messages
const langchain = drive.langChain(tools);  // { name, description, schema, func }[]
const vercel = drive.vercelAI(tools);      // { description, inputSchema, execute } per tool
```

With AI SDK 5 or later, wrap each Vercel AI tool as `tool({ description, inputSchema: jsonSchema(def.inputSchema), execute: def.execute })`; [`examples/_shared/ai-sdk.ts`](./examples/_shared/ai-sdk.ts) has a ready helper. Full agent loops for each framework are in [`examples/`](./examples) (14 to 20).

### 2. As an MCP Server for Claude Desktop, Claude Code, Cursor and Other Hosts

**`mcpfs stdio`**, started by the host:

```json
{
  "mcpServers": {
    "cloud-mcpfs": {
      "command": "node",
      "args": ["/path/to/cloud-mcpfs/packages/cli/dist/index.js", "stdio"],
      "env": {
        "MCPFS_SQLITE_PATH": "/path/to/agent-drive/workspace.db",
        "R2_S3_ENDPOINT": "https://<account-id>.r2.cloudflarestorage.com",
        "R2_BUCKET": "my-agent-drive",
        "R2_ACCESS_KEY_ID": "<your-key>",
        "R2_SECRET_ACCESS_KEY": "<your-secret>"
      }
    }
  }
}
```

**`mcpfs serve`**, Streamable HTTP at `/mcp` (plus `GET /health`):

```bash
node packages/cli/dist/index.js serve --port 8787            # listens on 127.0.0.1 only

# Beyond localhost (Docker, a VPS), keys are required:
MCPFS_HOST=0.0.0.0 MCPFS_API_KEYS="ci:read+write:<secret-16+-chars>, viewer:read:<secret>" \
  node packages/cli/dist/index.js serve --port 8787
```

Clients send `Authorization: Bearer <secret>`; each key's name becomes the agent in the audit log and its scopes decide what it may do. `MCPFS_API_KEY` alone still works as one key with every scope. Examples [10](./examples/10-mcp-stdio-client.ts) and [11](./examples/11-mcp-http-serve.ts) connect the official MCP client to each server.

One request can't take the server down or fill its memory. A body over `MCPFS_MAX_BODY_BYTES` (16 MiB) gets `413`, a batch over `MCPFS_MAX_BATCH` (100 calls) is refused whole, and a batch runs `MCPFS_BATCH_CONCURRENCY` (8) calls at a time.

### 3. Optional: Deploy on Your Own Cloudflare Account (`packages/worker`)

`packages/worker` is a deployment template: a Worker in front of one SQLite Durable Object per workspace, chunks in R2, and optional D1 FTS5.

```bash
npx wrangler r2 bucket create mcpfs
# Optional D1 FTS5:
# npx wrangler d1 create mcpfs-index
# npx wrangler d1 execute mcpfs-index --remote --file packages/worker/migrations/0001_mcpfs_d1_index.sql
pnpm --filter @cloud-mcpfs/worker deploy
npx wrangler secret put MCPFS_API_KEYS --config packages/worker/wrangler.jsonc
```

The Worker answers `503` until keys are set (each at least 16 characters). For local `wrangler dev` only, `MCPFS_INSECURE_NO_AUTH=1` turns auth off. Talk to it with `McpfsClient` from `@cloud-mcpfs/sdk`, or point an MCP host at `https://<worker>/mcp?workspace=<name>`; [example 12](./examples/12-worker-client.ts) does both.

---

## Status

Cloud-MCPFS is pre-1.0. The engine, memory, search and MCP server are implemented and tested, and APIs may still change. Fixes found in a full review are landing as small pull requests, each with a test that fails before the fix: garbage collection on deep trees and under concurrent writes, reads of missing data, deep fork chains, restore, server and Worker authentication, and stricter MCP argument checking. Until they merge, run `gc` only on data you can restore, and don't expose `mcpfs serve` or the Worker beyond localhost without keys. Open work: [pull requests](https://github.com/Amon20044/cloud-mcpfs/pulls).

---

## Development

- `pnpm check` builds, typechecks and runs the Vitest suites. [CONTRIBUTING.md](./CONTRIBUTING.md) and [docs/ENGINEERING.md](./docs/ENGINEERING.md) cover the workflow and the SQLite standards (numbered migrations, one transaction per multi-row change).
- `pnpm stress` runs randomized operation sequences against a reference model and shrinks any failure to a replayable trace ([stress/README.md](./stress/README.md)). CI runs fresh seeds on every pull request and a longer soak nightly.
- `cd examples && pnpm all` runs all 25 examples; CI does the same with no API keys.
- Every pull request adds a short note in [`changes/`](./changes) instead of editing `CHANGELOG.md`, so parallel pull requests never conflict.

---

## Documentation

- [examples/README.md](./examples/README.md): what each of the 25 examples shows and how to run them with a real model.
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md): top-level architecture, the six systems, stable node storage, 4-layer search and the disposable compute lifecycle.
- [docs/USE-CASES.md](./docs/USE-CASES.md): use cases with architectures and SDK recipes.
- [docs/CAPABILITY-MATRIX.md](./docs/CAPABILITY-MATRIX.md): what is implemented, what is a contract only, and explicit non-claims.
- [docs/SYSTEM-DESIGN.md](./docs/SYSTEM-DESIGN.md): overlay MVCC, FastCDC, crash safety and configuration.
- [docs/AGENT-MEMORY.md](./docs/AGENT-MEMORY.md): a forkable, rollback-safe long-term memory on Linux filesystem semantics.
- [skills/cloud-mcpfs/SKILL.md](./skills/cloud-mcpfs/SKILL.md): the Agent Skill with progressive references.
- [BENCHMARKS.md](./BENCHMARKS.md): scale benchmark (10K to 10M entries), local kernel and FastCDC results, and the Worker-template reference run.

## Glama MCP Listing

Explore Cloud-MCPFS on [Glama](https://glama.ai/mcp/servers/Amon20044/cloud-mcpfs) to browse all 67 tools, review the quality score, or test the server online with [MCP Inspector](https://glama.ai/mcp/inspector).

<a href="https://glama.ai/mcp/servers/Amon20044/cloud-mcpfs">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/Amon20044/cloud-mcpfs/badge" alt="Cloud-MCPFS MCP server" />
</a>

## License

MIT © 2026 Amon Sharma

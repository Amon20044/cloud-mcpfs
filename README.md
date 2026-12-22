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

# Cloud-MCPFS

**A persistent filesystem and memory for AI agents.** Keep your assistant's notes, files and drafts when its process exits. Give a coding agent a copy-on-write branch to edit. Review what changed before merging it back.

[Install from npm](https://www.npmjs.com/package/cloud-mcpfs) · [Personal agent quickstart](docs/QUICKSTART.md) · [Storage adapters](docs/INTEGRATIONS.md) · [MCP setup](llms-install.md) · [FAQ](docs/FAQ.md) · [Benchmarks](BENCHMARKS.md) · [llms.txt](llms.txt)

## Start with one package

Install the SDK, core and `mcpfs` command together. Use a patched Node.js release with built-in SQLite, at least 22.13.0. There are no third-party runtime dependencies.

```sh
npm install --save-exact cloud-mcpfs@0.1
```

The command selects the newest published 0.1 patch and records its exact version. Check it with `npm ls cloud-mcpfs`. If it is 0.1.0, use a disposable local workspace. For a service that handles real credentials, use the [0.1.1 source or newer](docs/CI.md#reproduce-the-public-artifact) for the updated CLI diagnostics.

Save this as `quickstart.mjs` and run `node quickstart.mjs` in a fresh project. The example uses your disk. No model key, cloud account or server is needed.

```js
import { createSelfHostedMcpfs } from 'cloud-mcpfs'

const drive = createSelfHostedMcpfs({ sqlitePath: './workspace.db', env: {} })
try {
  await drive.vfs.writeFile('/notes/brief.md', 'Keep the original footage.', { createParents: true })
  console.log(await drive.vfs.readText('/notes/brief.md'))
} finally {
  drive.close()
}
```

The output is `Keep the original footage.` Reopen the same database and blob directory to continue. [Try the restart test and a read-only agent](docs/QUICKSTART.md) or [connect your own R2 or S3 bucket](docs/INTEGRATIONS.md).

## Which interface should I use?

| Goal | Entry point |
| --- | --- |
| Run an agent in Node.js | `createSelfHostedMcpfs` from `cloud-mcpfs` |
| Connect to a running service | `McpfsClient` from `cloud-mcpfs/sdk` |
| Integrate a Durable Object, R2 binding or custom blob store | `LinuxVfsEngine` from `cloud-mcpfs/core` |
| Give an MCP host a local drive | `npx --no-install mcpfs stdio` in an isolated project directory |
| Reuse the original across boards and check consent on each citation | [BrineVault with D1, PostgreSQL, MongoDB or SQLite](docs/INTEGRATIONS.md#postgresql-and-mongodb-with-brinevault) |

For an agent that cites a private file, keep the original and its permissions in [BrineVault](https://github.com/Amon20044/BrineVault). Store a small revision-bound pointer on the agent's drive. The following local demo checks what happens when the user withdraws consent. Use Node 26.15.1 for both packages.

```sh
npm install brinevault@0.1.0
node node_modules/brinevault/examples/coral/agent.mjs
```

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

## Source packages and agent skill

The scoped names below identify internal workspaces. The public package is `cloud-mcpfs`. Its subpaths are listed above.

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

## Build from source

Cloud-MCPFS is a library and an MCP server that you run yourself: inside your app or agent runtime, as a local MCP server, or on your own Cloudflare account. There is no hosted service.

```bash
git clone https://github.com/Amon20044/cloud-mcpfs.git
cd cloud-mcpfs
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm check             # typecheck + the Vitest suites

# then try the examples (Node 22.13+)
cd examples && pnpm install --frozen-lockfile --ignore-scripts
pnpm start 01-quickstart.ts
pnpm all               # all 25
```

Storage settings are read from the environment (`cp .env.example .env`). With no bucket configured, chunks go to a local folder.

### Add a tool adapter

With a drive open, tell the host exactly which operations the agent may request. This example exposes one read tool on a single branch and restricts the local actor to `/notes`. Keep the unrestricted drive in trusted code.

```js
const options = {
  include: ['fs_cat'], readOnly: true, branch: 'main', lockBranch: true,
  actor: { agent: 'reader', scopes: ['read'], allowedBranches: ['main'], allowedPrefixes: ['/notes'] }
}
const assistant = drive.openAI(options)
const result = await assistant.execute('fs_cat', { path: '/notes/brief.md' })
```

The same options work with `drive.anthropic`, `drive.langChain` and `drive.vercelAI`. Use [the local agent demo](docs/QUICKSTART.md) to test this without calling a model. The [repository examples](examples/README.md) include full framework loops.

### Connect an MCP host

Use [the stdio configuration](llms-install.md) for a trusted personal assistant, or start a loopback server with `npx --no-install mcpfs serve --port 8787`. A Streamable HTTP client uses `http://127.0.0.1:8787/mcp`. A JavaScript `McpfsClient` takes the origin without `/mcp`. Keep unauthenticated demos private. Configure scoped keys and TLS before accepting remote traffic.

### Deploy the optional Cloudflare Worker template

`packages/worker` is a deployment template: a Worker in front of one SQLite Durable Object per workspace, chunks in R2, and optional D1 FTS5.

```bash
npx wrangler r2 bucket create mcpfs
# Optional D1 FTS5:
# npx wrangler d1 create mcpfs-index
# npx wrangler d1 execute mcpfs-index --remote --file packages/worker/migrations/0001_mcpfs_d1_index.sql
pnpm --filter @cloud-mcpfs/worker deploy
npx wrangler secret put MCPFS_API_KEYS --config packages/worker/wrangler.jsonc
```

The Worker answers `503` until keys are set (each at least 16 characters). For local `wrangler dev` only, `MCPFS_INSECURE_NO_AUTH=1` turns auth off. Talk to it with `McpfsClient` from `cloud-mcpfs/sdk`, or point an MCP host at `https://<worker>/mcp?workspace=<name>`; [example 12](./examples/12-worker-client.ts) does both.

---

## Status

The 0.1 series is for early adopters. Test permissions, backups and restore with your own workload before relying on it. Keep a recoverable copy before garbage collection. See [the stress issue register](stress/known-issues.json) and [open changes](https://github.com/Amon20044/cloud-mcpfs/pulls).

---

## Development

- `pnpm check` builds, typechecks and runs the Vitest suites. [CONTRIBUTING.md](./CONTRIBUTING.md) and [docs/ENGINEERING.md](./docs/ENGINEERING.md) cover the workflow and the SQLite standards (numbered migrations, one transaction per multi-row change).
- `pnpm stress` runs randomized operation sequences against a reference model and shrinks any failure to a replayable trace ([stress/README.md](./stress/README.md)). CI runs fresh seeds on every pull request and a longer soak nightly.
- `cd examples && pnpm all` runs all 25 examples; CI does the same with no API keys.
- Every pull request adds a short note in [`changes/`](./changes) instead of editing `CHANGELOG.md`, so parallel pull requests never conflict.

---

## Documentation

- [Quickstart for personal agents](docs/QUICKSTART.md)
- [Cloudflare, SQLite, R2, S3 and application databases](docs/INTEGRATIONS.md)
- [Frequently asked questions](docs/FAQ.md)
- [Agent-readable index](llms.txt)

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

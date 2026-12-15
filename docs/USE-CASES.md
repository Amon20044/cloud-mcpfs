# Cloud-MCPFS Use Cases & Production Patterns

Cloud-MCPFS turns stateless LLM tool calls into **permanent, concurrent, rollback-safe agent workspaces**. Below are six real-world architectures you can build today (and how optional disposable compute extends them).

![Cloud-MCPFS Use Cases Showcase](../assets/mockup-use-cases.png)

---

## Use Case 1: Autonomous Multi-Agent Coding Swarms (O(1) CoW Forks)

**Problem:** 25–100 coding agents need to explore fixes, refactor modules, and run experiments on the same repository simultaneously without overwriting each other's files or duplicating gigabytes of storage.

**How Cloud-MCPFS solves it:**
- Each agent calls `fork("main", "agent-042")` — a single SQLite INSERT (`0.026 ms` local / `83.4 ms` live Cloudflare edge) sharing 100% of immutable R2 FastCDC chunks (**96.15% storage saved**).
- Agents inspect targeted slices with `cat(path, { startLine, endLine, numberLines: true })`, preview unified diffs with `previewPatch`, and commit surgically with `applyPatch` + `expectedVersion` + `idempotencyKey`.
- A reviewer agent inspects `diff("main", "agent-042")` and runs a conflict-checked 3-way `merge("agent-042", "main", { strategy: "abort" })`.

```ts
import { McpfsClient } from "@cloud-mcpfs/sdk";

const base = new McpfsClient({ baseUrl: process.env.MCPFS_URL!, workspace: "monorepo", apiKey: process.env.MCPFS_API_KEY });

// Spawn 10 isolated agent branches in parallel — O(1) metadata rows, zero copied R2 blobs
await Promise.all(Array.from({ length: 10 }, (_, i) => base.fork(`agent-${i}`, "main")));

const agent = base.onBranch("agent-3");
const st = await agent.stat("/src/router.ts");

await agent.editLines("/src/router.ts", {
  startLine: 42,
  endLine: 48,
  replacement: "export const timeoutMs = 5_000;",
  expectedVersion: st.version,
  idempotencyKey: "task-91-timeout-fix",
});

// Safe 3-way merge back to main with automatic conflict detection
const merge = await base.merge("agent-3", "main", "abort");
```

---

## Use Case 2: 24×7 Autonomous Research & Monitoring Agents

**Problem:** An agent monitors 500 websites, changelogs, or repositories every 15 minutes over months, accumulating raw snapshots, extracted text, diffs, and weekly executive reports. Keeping a dedicated VM or container alive 24 hours/day wastes >95% of compute budget on idle time.

**How Cloud-MCPFS solves it:**
- **Permanent state, zero idle VMs:** The workspace, raw sources, extracted notes, and 4-tier `AgentMemory` live permanently in Cloudflare R2 + SQLite Durable Object.
- **On-demand execution:** Most cycles only need HTTP ingestion, diffing, `fs_search` (`mode: "balanced"` via D1 FTS5), and surgical report updates — requiring **zero containers**. When heavy Python/build compute is needed (e.g., 30 seconds every 15 minutes), attach an optional `ComputeProvider`, hydrate only `/work/current`, verify checksums (`verifyChecksum`), commit `snapshot("run-2026-12-14")`, and destroy the container immediately (**48 min/day active vs 1,440 min/day always-on = 96.7% compute time reduction**).

![Cloud-MCPFS Workspace & Memory Console Mockup](../assets/mockup-workspace-console.png)

---

## Use Case 3: Cross-Framework Persistent Agent Memory Brain

**Problem:** Your stack uses Claude for architecture, DeepSeek/OpenAI for rapid coding, and Vercel AI / LangGraph for user-facing chat. Each framework traps conversation memory in its own ephemeral format or forces an opaque vector database you cannot diff, inspect, or roll back.

**How Cloud-MCPFS solves it:**
- **Everything is a File:** `AgentMemory` stores clean Markdown + YAML frontmatter across 4 configurable tiers (`working`, `episodic`, `semantic`, `procedural`).
- **One brain, any framework:** Plug the exact same `McpfsClient` into `toAnthropicTools`, `toOpenAITools`, `toVercelAITools`, `toLangChainTools`, or remote Streamable HTTP `/mcp`.
- **Belief evolution without silent corruption:** Use `memory.supersede(oldPath, replacement)` to record provenance xattrs (`memory.superseded_by` / `memory.supersedes`), `memory.checkpoint()` before risky consolidation, and `memory.rollback()` in O(delta) time if an agent hallucinates.

```ts
import { McpfsClient, RemoteAgentMemory, toAnthropicTools, toOpenAITools } from "@cloud-mcpfs/sdk";

const client = new McpfsClient({ baseUrl: process.env.MCPFS_URL!, workspace: "org-brain", apiKey: process.env.MCPFS_API_KEY });
const memory = new RemoteAgentMemory(client);

// Any agent records validated engineering knowledge
await memory.remember({
  tier: "procedural",
  key: "deploy-zero-downtime",
  tags: ["ops", "cloudflare"],
  content: "1. Run pnpm check\n2. Snapshot main\n3. Deploy Worker\n4. Verify /health",
});

// Share the exact same workspace & memory tools across Claude AND OpenAI/DeepSeek
const claudeTools = toAnthropicTools(client, { categories: ["read", "search", "memory"] });
const openaiTools = toOpenAITools(client, { categories: ["read", "write", "search", "memory"] });
```

---

## Use Case 4: Resource-Bounded Enterprise Knowledge & Document Search

**Problem:** Agents searching workspaces with thousands of documents often blow up latency and R2 egress bills by reading every object, or receive stale results from an out-of-sync search index that leaks deleted files.

**How Cloud-MCPFS solves it:**
- **Authoritative 4-layer search:** `L0:cwd` + `L1:tree` + `L2:D1 FTS5 BM25` run in parallel, and every L2 hit is verified against live VFS permissions and paths before returning.
- **Explicit cost & latency budgets:** Agents pick `mode: "quick"` (0 R2 reads), `"balanced"` (D1 FTS5), or `"deep"` with hard guardrails (`extensions`, `exclude`, `deadlineMs`, `maxScanBytes`, `maxStorageRequests`), receiving exact telemetry (`complete`, `budgetExceeded`, `usage.bytesScanned`).

```ts
const res = await client.search("rate limiter backoff", {
  cwd: "/services/gateway",
  mode: "balanced",
  extensions: [".ts", ".md"],
  exclude: ["**/dist/**", "**/*.min.js"],
  maxScanBytes: 2 * 1024 * 1024,
  deadlineMs: 500,
});
console.log(res.hits, res.usage, res.complete);
```

---

## Use Case 5: Human + AI Collaborative Workspace (FUSE3 Mount + Live Watch)

**Problem:** Engineers want to inspect, edit, and review an autonomous agent's workspace using their normal local IDE (`VS Code`, `Cursor`, `vim`, `rg`) while the agent continues editing remotely over MCP.

**How Cloud-MCPFS solves it:**
- Mount any workspace & branch directly onto Linux via `packages/fuse/mcpfs_fuse.py`:
  ```bash
  python packages/fuse/mcpfs_fuse.py https://mcpfs-edge.example.workers.dev /mnt/agent-ws --workspace prod-ops --branch agent-review
  ```
- Subscribe to real-time file events (`CREATE`, `MODIFY`, `RENAME`, `DELETE`, `SNAPSHOT`, `MERGE`) over the Durable Object's Hibernatable WebSocket `/watch` endpoint.
- Protect concurrent edits with advisory `flock` leases and reversible `trash` / `restoreTrash`.

---

## Use Case 6: Fault-Tolerant, Audit-Compliant Autonomous Workflows

**Problem:** Long-running agent jobs suffer network timeouts, duplicate tool retries, accidental deletes, and compliance audits requiring proof of *who* changed *what* and *when*.

**How Cloud-MCPFS solves it:**
- **Retry idempotency:** Passing `idempotencyKey` ensures duplicate network retries return the exact original result without double-applying patches or bumping file versions.
- **Full recovery stack:** Per-file `listVersions` / `restoreVersion` (non-destructive), reversible `trash` / `restoreTrash` (GC-safe), workspace-wide O(1) `snapshot` / `restore`, and SHA-256 `checksum` / `verifyChecksum`.
- **Multi-tenant governance:** Server-side `ActorContext` RBAC (`scopes`, `allowedPrefixes`, `allowedBranches`) plus an immutable per-agent `audit_log`.

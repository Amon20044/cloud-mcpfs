# Persistent memory for an AI agent

A personal assistant can save a preference on one run, recall it after a restart and retire it when it changes. Cloud-MCPFS stores memory as versioned files. The host decides which observations are worth keeping and which tool calls can read or change them.

[Run a local example](QUICKSTART.md) · [Choose a storage adapter](INTEGRATIONS.md) · [MCP client setup](../llms-install.md)

## Where does memory live?

Every path below is configurable via `config.memory` (`MemoryLayoutConfig`):

```text
/memory/
├── semantic/                   # Verified long-term facts, preferences, system decisions
│   ├── architecture.md
│   └── user-preferences.md
├── episodic/                   # Timestamped session observations & tool outcomes
│   └── 2026-12-14/
│       └── deploy-benchmark.md
├── procedural/                 # Reusable runbooks, debugging playbooks & learned skills
│   └── rollback-incident.md
└── working/                    # Short-lived scratchpads on isolated CoW session branches
    └── task-42.md
```

Each memory file is plain **Markdown with YAML frontmatter** (`tier`, `key`, `updated_at`, `source`, `confidence`, `tags`), so:
- Humans can read, edit, or `diff` an agent's memory directly using standard tools (`cat`, `grep`, `tree`, FUSE mount).
- Agents can surgically update lines (`fs_edit_lines`, `fs_copy_lines`) instead of rewriting whole documents.
- The Node drive uses local SQLite FTS5 by default. The Worker can use an optional D1 search index. Retrieval time depends on the corpus and search budget.

---

## How can an agent propose a change safely?

Use a branch for each run. Give the agent a scoped client. Keep consolidation and rollback under host control. This snippet assumes an authenticated service and a trusted reviewer before the merge.

```ts
import { McpfsClient, RemoteAgentMemory } from "cloud-mcpfs/sdk";

const client = new McpfsClient({
  baseUrl: process.env.MCPFS_URL!,
  workspace: "research-agent",
  apiKey: process.env.MCPFS_API_KEY,
  agent: "planner-1",
});

const memory = new RemoteAgentMemory(client);

// 1. Fork an O(1) CoW session branch (zero storage duplication, instant isolation)
const session = await memory.startSession("incident-402");

// 2. Agent writes episodic observations & scratch notes strictly on its branch
await memory.remember({
  tier: "episodic",
  key: "root-cause-p99",
  content: "Connection pool saturation at 400 concurrent requests drove p99 from 18ms to 1.4s.",
  tags: ["latency", "postgres", "pool"],
  confidence: 0.95,
  branch: session.branch,
});

// 3. Recall across L0:cwd + L1:tree + L2:D1-FTS5 + L3:R2 in parallel
const hits = await memory.recall("connection pool p99 saturation", {
  branch: session.branch,
  limit: 5,
});

// 4. Consolidate into main: auto-creates an O(1) pre-merge checkpoint + runs 3-way merge
const { checkpoint, merge } = await memory.consolidateSession(session.branch);

// 5. If evaluation fails later, roll back memory instantaneously
if (!merge.ok) {
  console.log("Resolve conflicts before promoting:", merge.conflicts);
}
// Or revert everything after a bad run:
// await memory.rollback(checkpoint.name);
```

---

## How do tool adapters work?

The registry contains **67 MCP tools**. Select just the operations a task needs. The following snippets share the same `client`. Use a scoped API key and enforce access on the server.

### OpenAI / DeepSeek / OpenCode / Groq / xAI
```ts
import { McpfsClient, toOpenAITools } from "cloud-mcpfs/sdk";

const client = new McpfsClient({ baseUrl: process.env.MCPFS_URL!, workspace: "app", apiKey: process.env.MCPFS_API_KEY });
const { tools, handleToolCall } = toOpenAITools(client, {
  include: ["fs_cat", "fs_search"], readOnly: true,
  branch: "main",
  lockBranch: true, // prevent the LLM from escaping its forked branch
});

// Pass `tools` straight to chat.completions.create({ model, messages, tools })
// For each returned tool_call:
// const toolMsg = await handleToolCall(toolCall);
```

### Anthropic Claude SDK
```ts
import { toAnthropicTools } from "cloud-mcpfs/sdk";

const { tools, handleToolUse } = toAnthropicTools(client, { include: ["fs_cat"], readOnly: true });
// Pass `tools` to anthropic.messages.create({ model, max_tokens, tools, messages })
// For each tool_use block:
// const resultBlock = await handleToolUse(block);
```

### Vercel AI SDK
```ts
import { toVercelAITools } from "cloud-mcpfs/sdk";

const tools = toVercelAITools(client, {
  include: ["fs_cat", "fs_edit_lines", "fs_copy_lines", "fs_search", "fs_search_occurrences", "memory_remember", "memory_recall"],
});
// Wrap each definition with the framework adapter in examples/_shared/ai-sdk.ts.
```

### LangChain / LangGraph
```ts
import { toLangChainTools } from "cloud-mcpfs/sdk";

const tools = toLangChainTools(client, { categories: ["read", "search", "memory"] });
```

### Native MCP clients

Use [the local stdio example](../llms-install.md) or pass the service URL and scoped headers through the host's secure configuration. Never print a configuration object that contains credentials.

# Using Cloud MCPFS as an Agent's Persistent Brain & Long-Term Memory

Why do AI agents forget, hallucinate over stale context, or overwrite each other's work? Because most agent runtimes either keep state in ephemeral local `/tmp` folders or dump everything into an uninspectable vector store where facts can't be diffed, branched, surgically edited, or rolled back.

Cloud MCPFS turns **Linux filesystem primitives** into a **persistent, forkable, auditable agent memory engine** ("Everything is a File").

---

## 1. Four-Tier Memory Layout (100% Configurable)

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
- Every write automatically indexes into **D1 FTS5**, powering sub-10ms 4-layer `memory_recall()`.

---

## 2. Safe Multi-Agent Memory Lifecycle (Fork -> Work -> Verify -> Merge)

Never let an autonomous agent mutate shared production memory directly without a safety net:

```ts
import { McpfsClient, RemoteAgentMemory } from "@cloud-mcpfs/sdk";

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

## 3. Drop-In Tool Calling in Any AI Framework (Zero Boilerplate)

All **42 Linux FS, surgical line-editing, occurrence search, branching, and memory tools** are exposed through zero-dependency adapters in `@cloud-mcpfs/sdk`:

### OpenAI / DeepSeek / OpenCode / Groq / xAI
```ts
import { McpfsClient, toOpenAITools } from "@cloud-mcpfs/sdk";

const client = new McpfsClient({ baseUrl: process.env.MCPFS_URL!, workspace: "app", apiKey: process.env.MCPFS_API_KEY });
const { tools, handleToolCall } = toOpenAITools(client, {
  categories: ["read", "write", "search", "memory"], // optional filter
  branch: "agent/feature-x",
  lockBranch: true, // prevent the LLM from escaping its forked branch
});

// Pass `tools` straight to chat.completions.create({ model, messages, tools })
// For each returned tool_call:
// const toolMsg = await handleToolCall(toolCall);
```

### Anthropic Claude SDK
```ts
import { toAnthropicTools } from "@cloud-mcpfs/sdk";

const { tools, handleToolUse } = toAnthropicTools(client, { readOnly: false });
// Pass `tools` to anthropic.messages.create({ model, max_tokens, tools, messages })
// For each tool_use block:
// const resultBlock = await handleToolUse(block);
```

### Vercel AI SDK
```ts
import { toVercelAITools } from "@cloud-mcpfs/sdk";

const tools = toVercelAITools(client, {
  include: ["fs_cat", "fs_edit_lines", "fs_copy_lines", "fs_search", "fs_search_occurrences", "memory_remember", "memory_recall"],
});
// Pass `tools` straight to generateText({ model, tools, prompt })
```

### LangChain / LangGraph
```ts
import { toLangChainTools } from "@cloud-mcpfs/sdk";

const tools = toLangChainTools(client, { categories: ["read", "search", "memory"] });
```

### Native MCP (Claude Desktop, Cursor, Windsurf, T3 Code, Codex)
```ts
import { toMcpServerConfig } from "@cloud-mcpfs/sdk";

console.log(JSON.stringify(toMcpServerConfig({
  baseUrl: process.env.MCPFS_URL!,
  workspace: "my-repo",
  apiKey: process.env.MCPFS_API_KEY,
  agent: "cursor",
}), null, 2));
```

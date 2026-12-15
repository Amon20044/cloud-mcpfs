# Cloud MCPFS examples

25 runnable examples, from a first file write to multi-agent workflows on
LangGraph. Every example runs offline: the ones that use a language model play
a short script of the tool calls a model would make, so you can read and run
them without an API key, and CI runs all of them on every pull request.

## Run them

```bash
# from the repo root: build the packages the examples link to
pnpm install && pnpm build

cd examples
pnpm install
pnpm start 01-quickstart.ts   # one example
pnpm all                      # every example, fails if any fails
pnpm all 14 16 21             # a few by number
```

Node 22.13 or later. Each example opens its own drive (SQLite in memory unless
it says otherwise), so they don't depend on each other.

### With a real model

Set a key and a model id, and the LLM examples call the real model instead of
the script:

| Provider | Set | Used by |
| --- | --- | --- |
| OpenAI | `OPENAI_API_KEY`, `OPENAI_MODEL` | 14, 15, 16, 17, 19, 21, 24 |
| Anthropic | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | 14, 15, 16, 17, 20, 21, 24 |

When both are set, OpenAI is used, except 20 which only speaks Anthropic. A
real model may take a different path than the script, so the checks that pin
the script's exact result are skipped in live mode.

## The examples

### The drive

| # | Example | Shows |
| --- | --- | --- |
| 01 | [quickstart](01-quickstart.ts) | write, ls, cat, stat, append, line ranges, tree |
| 02 | [precise-edits](02-precise-edits.ts) | string and line edits, patch preview and apply, version checks, history and restore |
| 03 | [branches-and-merge](03-branches-and-merge.ts) | fork, diff, three-way merge, conflicts and strategies |
| 04 | [snapshots-and-undo](04-snapshots-and-undo.ts) | snapshot and restore, trash and restore from trash |
| 05 | [search](05-search.ts) | layered search, filters, grep, occurrences with context, find |
| 06 | [agent-memory](06-agent-memory.ts) | memory tiers, ranked recall, supersede with provenance, session branches |
| 07 | [permissions-sandbox](07-permissions-sandbox.ts) | read-only agents, path and branch jails, trimmed tool lists, locked branches |
| 08 | [persistence](08-persistence.ts) | SQLite file and blob folder on disk, reopen and continue |
| 13 | [storage-dedup](13-storage-dedup.ts) | content-defined chunks, dedup across versions, free forks |
| 25 | [shell-session](25-shell-session.ts) | per-agent `pwd`, `cd`, `pushd`, `popd`, relative paths |

### MCP

| # | Example | Shows |
| --- | --- | --- |
| 09 | [mcp-in-process](09-mcp-in-process.ts) | JSON-RPC `initialize`, `tools/list`, `tools/call` without a server |
| 10 | [mcp-stdio-client](10-mcp-stdio-client.ts) | the official MCP client driving `mcpfs stdio`, plus the host config |
| 11 | [mcp-http-serve](11-mcp-http-serve.ts) | the official MCP client over HTTP against `mcpfs serve` |
| 12 | [worker-client](12-worker-client.ts) | `McpfsClient`, `createPosixFs` and tool adapters against a deployed Worker |

### Agent frameworks

| # | Example | Shows |
| --- | --- | --- |
| 14 | [vercel-ai-sdk-agent](14-vercel-ai-sdk-agent.ts) | `generateText` agent fixing code on a locked branch, reviewed and merged |
| 15 | [vercel-ai-sdk-streaming](15-vercel-ai-sdk-streaming.ts) | `streamText` code review with read-only tools only |
| 16 | [langchain-tools](16-langchain-tools.ts) | LangChain tools, `bindTools` and a plain tool loop |
| 17 | [langgraph-react-agent](17-langgraph-react-agent.ts) | `createReactAgent` with memory that outlives the conversation |
| 18 | [langgraph-workflow](18-langgraph-workflow.ts) | `StateGraph` plan, write, review, retry, merge on one branch |
| 19 | [openai-sdk-agent](19-openai-sdk-agent.ts) | OpenAI Chat Completions tool loop triaging an inbox |
| 20 | [anthropic-sdk-agent](20-anthropic-sdk-agent.ts) | Anthropic Messages tool loop turning notes into action items |

### Use cases

| # | Example | Shows |
| --- | --- | --- |
| 21 | [personal-ai-agent](21-personal-ai-agent.ts) | a personal assistant with todo, journal and memory on disk, one session branch per chat |
| 22 | [multi-agent-sandbox](22-multi-agent-sandbox.ts) | three jailed agents in parallel on their own branches, merged, with an audit log |
| 23 | [coding-agent-patch](23-coding-agent-patch.ts) | patch, rename, run the tests from the branch, merge only if main didn't move |
| 24 | [rag-knowledge-base](24-rag-knowledge-base.ts) | retrieval with the drive's search and answers citing `path:line` |

## Using the pieces in your own code

- `_shared/ai-sdk.ts` has `mcpfsToolSet()`, which wraps `toVercelAITools()` in
  AI SDK `tool()` and `jsonSchema()`. AI SDK 5 and later need that wrapper; the
  raw definitions fail with `schema is not a function`.
- `_shared/langchain.ts` has `mcpfsLangChainTools()` and `ScriptedChatModel`,
  a small chat model that plays a script and supports `bindTools`, handy for
  testing your own agents offline.
- Pick tools with `include`, `categories`, `readOnly` or `exclude`, and pin
  them with `branch` + `lockBranch` and an `actor`, as in 07, 14 and 22.

## Servers and auth

- `mcpfs serve` listens on 127.0.0.1 by default. Set `MCPFS_API_KEY` before
  exposing it anywhere else.
- The Worker answers 503 until `MCPFS_API_KEYS` is set
  (`wrangler secret put MCPFS_API_KEYS`, keys of at least 16 characters).
  `MCPFS_INSECURE_NO_AUTH=1` turns auth off for local `wrangler dev` only.
- `McpfsClient` talks to the Worker's `/v1` API; `mcpfs serve` only offers
  `/mcp`, so use an MCP client for it (example 11).

## Known gaps the examples work around

These are tracked in the project plan and will be fixed in the library:

- Tools that return lists (`fs_ls`, `fs_find`, `memory_list` and others) send
  an array as `structuredContent`, which the official MCP client rejects. 10
  and 11 call tools that return objects.
- A failed tool call comes back as a JSON-RPC error instead of a tool result
  with `isError`, so MCP clients surface it as an exception (09 shows this).
- Line counts treat a trailing newline as an extra empty line, so `wc` and
  `tail` are off by one (visible in 25).
- `memory_recall` fails for an agent jailed to `/memory`, because search walks
  from `/`. 17 runs its agent without a path jail for now.

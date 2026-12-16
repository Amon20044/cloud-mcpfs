# @cloud-mcpfs/sdk

TypeScript SDK for Cloud MCPFS, a persistent, versioned filesystem and memory for AI agents.

- `@cloud-mcpfs/sdk/node`: `createSelfHostedMcpfs()` runs the drive in your own process on a SQLite file and your R2/S3 bucket or local disk, with tools ready for OpenAI, Anthropic, Vercel AI SDK, LangChain and MCP.
- `@cloud-mcpfs/sdk`: `McpfsClient` and `RemoteAgentMemory` talk to a running server (`mcpfs serve` or your Cloudflare Worker) over MCP, plus a Node `fs.promises`-style adapter.

```bash
npm install @cloud-mcpfs/sdk
```

```ts
import { createSelfHostedMcpfs } from "@cloud-mcpfs/sdk/node";

const drive = createSelfHostedMcpfs(); // ./.mcpfs/workspace.db, chunks on local disk unless a bucket is configured
await drive.vfs.writeFile("/notes/plan.md", "# Plan\n", { createParents: true });
const openai = drive.openAI({ branch: "main" }); // { tools, handleToolCall }
```

```ts
import { McpfsClient } from "@cloud-mcpfs/sdk";

const client = new McpfsClient({ baseUrl: "http://127.0.0.1:8787", apiKey: process.env.MCPFS_API_KEY });
await client.writeFile("/notes/a.md", "hello");
console.log(await client.readText("/notes/a.md"));
```

Requires Node 22 or later. Storage settings, keys and examples: <https://github.com/Amon20044/cloud-mcpfs#readme>. MIT licensed.

# Installing Cloud-MCPFS (`cloud-mcpfs`) for AI Clients

This guide lets an AI coding assistant or user deploy and connect Cloud-MCPFS via Streamable HTTP MCP (`2025-03-26`), Node/TypeScript SDK, or Linux FUSE3.

## Option 1: Connect an MCP Client to a Running Cloud-MCPFS Endpoint

Add the following entry to your MCP client config (Claude Desktop, Claude Code, Cursor, T3 Code, Windsurf, or OpenAI Agents SDK):

```json
{
  "mcpServers": {
    "cloud-mcpfs": {
      "type": "streamable-http",
      "url": "https://<your-worker>.workers.dev/mcp?workspace=default",
      "headers": {
        "Authorization": "Bearer <YOUR_MCPFS_API_KEY>",
        "x-mcpfs-agent": "assistant"
      }
    }
  }
}
```

Verify connectivity:
```bash
curl -s https://<your-worker>.workers.dev/health
```

## Option 2: Self-Host on Cloudflare Workers + R2 + Optional D1

```bash
git clone https://github.com/Amon20044/cloud-mcpfs.git
cd cloud-mcpfs
pnpm install
pnpm build
pnpm check

# Create R2 bucket (required)
npx wrangler r2 bucket create mcpfs

# Optional: Create D1 database for L2 global FTS5 BM25 search
npx wrangler d1 create mcpfs-index
npx wrangler d1 execute mcpfs-index --remote --file packages/worker/migrations/0001_mcpfs_d1_index.sql

# Deploy Worker + SQLite Durable Object
pnpm --filter @mcpfs/worker deploy

# Set bearer API key secret
npx wrangler secret put MCPFS_API_KEY --config packages/worker/wrangler.jsonc
```

## Option 3: Embed Directly in TypeScript / Any Agent Framework

```ts
import { McpfsClient, toOpenAITools, toAnthropicTools, toVercelAITools, toLangChainTools } from "@mcpfs/sdk";

const client = new McpfsClient({
  baseUrl: process.env.MCPFS_URL!,
  workspace: "agent-drive",
  apiKey: process.env.MCPFS_API_KEY,
});

// Pick your framework (single 56-tool canonical registry):
const openai = toOpenAITools(client);
const claude = toAnthropicTools(client);
const vercel = toVercelAITools(client);
const langchain = toLangChainTools(client);
```

## Agent Skill

Load `skills/cloud-mcpfs/SKILL.md` into your agent to teach surgical line/patch editing, budgeted 4-layer search, optimistic concurrency (`expectedVersion` + `idempotencyKey`), reversible `fs_trash`, and 4-tier `AgentMemory` hygiene.

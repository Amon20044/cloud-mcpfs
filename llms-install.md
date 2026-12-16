# Installing Cloud-MCPFS (`cloud-mcpfs`) — Self-Hosted Setup

Cloud-MCPFS is a **100% self-hosted** open-source library and MCP server. Bring your own R2 / S3 bucket (or local disk) and SQLite — no hosted third-party server or Cloudflare Worker is required.

## Option 1: Self-Hosted Local MCP (`stdio`) — Recommended for Claude Desktop, Cursor, T3 Code

```bash
git clone https://github.com/Amon20044/cloud-mcpfs.git
cd cloud-mcpfs
cp .env.example .env
pnpm install && pnpm build
```

Add to your MCP client configuration:

```json
{
  "mcpServers": {
    "cloud-mcpfs": {
      "command": "node",
      "args": ["/absolute/path/to/cloud-mcpfs/packages/cli/dist/index.js", "stdio"],
      "env": {
        "MCPFS_WORKSPACE": "default",
        "MCPFS_SQLITE_PATH": "./.mcpfs/workspace.db",
        "R2_S3_ENDPOINT": "https://<account-id>.r2.cloudflarestorage.com",
        "R2_BUCKET": "my-agent-drive",
        "R2_ACCESS_KEY_ID": "<your-r2-or-s3-key>",
        "R2_SECRET_ACCESS_KEY": "<your-r2-or-s3-secret>"
      }
    }
  }
}
```

*(Omit the `R2_*` env vars to store CAS chunks locally on disk at `./.mcpfs/blobs`.)*

## Option 2: Plug Directly Into Your Node / TypeScript Agent as a Library

```ts
import { createSelfHostedMcpfs, loadDotEnv } from "@cloud-mcpfs/sdk/node";

loadDotEnv(".env");
const drive = createSelfHostedMcpfs();

const openai = drive.openAI();
const claude = drive.anthropic();
const vercel = drive.vercelAI();
const langchain = drive.langChain();
```

## Option 3: Self-Hosted Streamable HTTP Server (`mcpfs serve`)

Run locally, in Docker, or on any VPS:

```bash
node packages/cli/dist/index.js serve --port 8787
```

Then connect any Streamable HTTP MCP client to `http://127.0.0.1:8787/mcp`.

## Option 4 (Optional): Deploy on Your Own Cloudflare Account

If you prefer edge SQLite Durable Objects + D1 + R2 on your own Cloudflare account, see `packages/worker/wrangler.jsonc` and deploy with `pnpm --filter @cloud-mcpfs/worker deploy`.

## Agent Skill

Load `skills/cloud-mcpfs/SKILL.md` into your agent to teach surgical line/patch editing, budgeted 4-layer search, optimistic concurrency (`expectedVersion` + `idempotencyKey`), reversible `fs_trash`, and 4-tier `AgentMemory`.

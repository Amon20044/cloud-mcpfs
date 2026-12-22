# Install Cloud-MCPFS for a personal agent or an MCP client

Install one public package with its SDK, filesystem engine and `mcpfs` executable. Use a patched Node.js version with built-in SQLite, at least 22.13.0. The package uses ES modules.

```sh
npm install --save-exact cloud-mcpfs@0.1
```

## Desktop MCP over stdio

Use an isolated directory owned by the user. Replace the three absolute paths below. The host launches the executable already installed in your project. No provider API key or cloud account is needed.

```json
{
  "mcpServers": {
    "cloud-mcpfs": {
      "command": "node",
      "args": ["/absolute/project/node_modules/cloud-mcpfs/dist/cli/index.js", "stdio"],
      "env": {
        "MCPFS_WORKSPACE": "personal",
        "MCPFS_SQLITE_PATH": "/private/agent/workspace.db",
        "MCPFS_BLOBS_DIR": "/private/agent/blobs"
      }
    }
  }
}
```

Use a trusted host and a private working directory without unrelated `.env` files. The CLI can inherit environment settings and reads local environment files. Clear inherited bucket credentials if the drive must stay local. Stdio has broad authority in this drive. To restrict tools and paths use the [embedded adapter example](docs/QUICKSTART.md#let-a-personal-assistant-work-on-a-draft). Never add secrets to a shared configuration.

## Node and local HTTP

- For an embedded drive, import `createSelfHostedMcpfs` from `cloud-mcpfs`. [Save a note, restart and read it](docs/QUICKSTART.md).
- For local Streamable HTTP, run `npx --no-install mcpfs serve --port 8787` and connect to `http://127.0.0.1:8787/mcp`. Use scoped keys and TLS for remote connections.
- For a remote SDK client, import `McpfsClient` from `cloud-mcpfs/sdk`. Set `baseUrl` to the origin, without the final `/mcp`.
- For Cloudflare use [the Durable Object and R2 recipe](docs/INTEGRATIONS.md). The Worker template lives in the source repository.
- For original files with revocable agent citations, use [BrineVault's storage plugin](https://github.com/Amon20044/BrineVault/blob/main/docs/plugin.md).

## First checks

List tools and confirm `fs_cat` is visible. Write a synthetic file into an authorized directory, read it back and restart the process using the same database and blob directory. A read-only session should reject a write. Do this before granting an agent access to real notes. See the [FAQ](docs/FAQ.md) and [agent index](llms.txt).

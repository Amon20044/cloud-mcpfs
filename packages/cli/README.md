# mcpfs CLI

The `mcpfs` command: run Cloud MCPFS as an MCP server over your own SQLite file and bucket, and work with files on any Cloud MCPFS server from the shell.

```bash
npm install --save-exact cloud-mcpfs@0.1
npx --no-install mcpfs serve --port 8787   # Streamable HTTP MCP at http://127.0.0.1:8787/mcp
npx --no-install mcpfs stdio               # MCP over stdin/stdout, for Claude Desktop, Claude Code, Cursor
```

As an MCP host config:

```json
{
  "mcpServers": {
    "cloud-mcpfs": { "command": "node", "args": ["/absolute/path/to/node_modules/cloud-mcpfs/dist/cli/index.js", "stdio"] }
  }
}
```

File commands talk to a running server (`MCPFS_URL`, default `http://127.0.0.1:8787`, with `MCPFS_API_KEY`):

```bash
npm install -g cloud-mcpfs@0.1
mcpfs write /notes/a.md "hello"
mcpfs cat /notes/a.md
mcpfs ls /notes
mcpfs fork experiment
```

Beyond localhost, `serve` requires keys (`MCPFS_API_KEYS`). Run `mcpfs` with no arguments for every command and setting. Requires Node 22.13.0 or later. Docs: <https://github.com/Amon20044/cloud-mcpfs#readme>. MIT licensed.

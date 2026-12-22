# Cloud-MCPFS

Give an AI agent a workspace that survives the process running it. Cloud-MCPFS stores files, branches, snapshots and searchable memory in SQLite with local disk or an optional Amazon S3 or Cloudflare R2 bucket for larger content.

Install one package for the Node.js SDK, filesystem engine and MCP command line. There are no third-party runtime dependencies. Use a current patched Node.js release with built-in SQLite enabled.

```sh
npm install cloud-mcpfs@0.1.0
```

## Save a note and read it back

Save this as `quickstart.mjs` in your project and run `node quickstart.mjs`.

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

The output is `Keep the original footage.` Reopen the same database and blob directory to continue the workspace. The example passes an empty environment to keep storage local. Use `:memory:` as the SQLite path for a disposable test.

## Connect an MCP client

Point your client at the installed `mcpfs` executable and pass `stdio`. You can also start a local HTTP endpoint for applications that use Streamable HTTP.

```sh
npx --no-install mcpfs serve --port 8787
```

In a second terminal in the same project, try the file commands.

```sh
npx --no-install mcpfs write /notes/a.md hello
npx --no-install mcpfs cat /notes/a.md
```

The local endpoint is `http://127.0.0.1:8787/mcp`. Use a dedicated working directory. The CLI can load local environment files. Stdio has broad workspace access. Keep unauthenticated services on loopback and configure scoped keys, TLS and access controls before serving others.

## Which import should I use?

| Import | Purpose |
| --- | --- |
| `cloud-mcpfs` | Create a Node drive or use the remote client |
| `cloud-mcpfs/sdk` | Remote client, filesystem adapter and tool adapters |
| `cloud-mcpfs/node` | Self-hosted SQLite drive and server helpers |
| `cloud-mcpfs/core` | Virtual filesystem, storage interfaces, memory and MCP tools |

## Pair it with BrineVault

Keep original media and search permissions in [BrineVault](https://github.com/Amon20044/BrineVault). Store a small reference in the agent workspace and check current access before resolving it. Remove saved excerpts when permission changes. See the [integration guide](https://github.com/Amon20044/BrineVault/blob/main/docs/coral.md).

[Source](https://github.com/Amon20044/cloud-mcpfs) · [Architecture](https://github.com/Amon20044/cloud-mcpfs/blob/main/docs/ARCHITECTURE.md) · [Benchmarks](https://github.com/Amon20044/cloud-mcpfs/blob/main/BENCHMARKS.md) · [MIT license](https://github.com/Amon20044/cloud-mcpfs/blob/main/LICENSE)

<p align="center"><img src="https://raw.githubusercontent.com/Amon20044/cloud-mcpfs/main/assets/hero-banner.png" width="940" alt="Cloud-MCPFS. A persistent drive for AI agents."></p>

# Cloud-MCPFS

Give an AI agent a workspace that survives the process running it. Cloud-MCPFS stores files, branches, snapshots and searchable memory in SQLite with local disk or an optional Amazon S3 or Cloudflare R2 bucket for larger content.

Install one package for the Node.js SDK, filesystem engine and MCP command line. There are no third-party runtime dependencies. Use a current patched Node.js release with built-in SQLite enabled.

```sh
npm install cloud-mcpfs@0.1.1
```

[Quickstart](https://github.com/Amon20044/cloud-mcpfs/blob/main/docs/QUICKSTART.md) · [MCP settings](https://github.com/Amon20044/cloud-mcpfs/blob/main/llms-install.md) · [Cloudflare and database adapters](https://github.com/Amon20044/cloud-mcpfs/blob/main/docs/INTEGRATIONS.md) · [FAQ](https://github.com/Amon20044/cloud-mcpfs/blob/main/docs/FAQ.md) · [llms.txt](https://github.com/Amon20044/cloud-mcpfs/blob/main/llms.txt)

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

## Give a personal agent one read tool

In the example above, add this code inside the `try` block after writing the file. It works offline. The host can pass the tool definition to an agent and run approved calls through the same adapter.

```js
const reader = drive.openAI({
  include: ['fs_cat'], readOnly: true, branch: 'main', lockBranch: true,
  actor: {
    agent: 'assistant', scopes: ['read'],
    allowedBranches: ['main'], allowedPrefixes: ['/notes']
  }
})
const note = await reader.execute('fs_cat', { path: '/notes/brief.md' })
console.log(note.content)
```

The drive also supports Anthropic, LangChain and Vercel AI tool adapters. Keep the unrestricted drive in trusted code. Treat the text returned by tools as untrusted. Use a separate workspace for each trust boundary.

## Which database or bucket should I connect?

| Deployment | Where data goes |
| --- | --- |
| Local Node, VPS or container | A persistent SQLite database and a private blob directory |
| Node with Cloudflare R2 or Amazon S3 | SQLite metadata and small content on the host, larger chunks in the configured bucket |
| Cloudflare Durable Object | SQLite storage plus an injected R2 binding and optional D1 search index |
| Existing PostgreSQL or MongoDB app | Keep your app's records there. The BrineVault plugin can map those records to versioned originals. |

The [integration guide](https://github.com/Amon20044/cloud-mcpfs/blob/main/docs/INTEGRATIONS.md) covers bucket setup, private credentials, an existing database client and a custom blob store. Back up the SQLite database and blob store together. Start with a disposable workspace and test recovery before storing irreplaceable data.

## Pair it with BrineVault

Keep original media and search permissions in [BrineVault](https://github.com/Amon20044/BrineVault). Store a small reference in the agent workspace and check current access before resolving it. Remove saved excerpts when permission changes. See the [integration guide](https://github.com/Amon20044/BrineVault/blob/main/docs/coral.md).

With Node 26.15.1, run this local example to verify that an agent can cite a brief and loses access after consent changes.

```sh
npm install brinevault@0.1.0
node node_modules/brinevault/examples/coral/agent.mjs
```

## Frequently asked questions

**Can an agent continue after a restart?** Yes. Reopen the same database and blob store with the same workspace configuration. The [restart example](https://github.com/Amon20044/cloud-mcpfs/blob/main/docs/QUICKSTART.md) demonstrates two separate processes.

**Do I need a vector database?** The Node drive uses SQLite FTS5 by default. You can save, recall and retire memory without a hosted model.

**Can two agents edit safely?** Fork a branch per task, review changes and use `expectedVersion` for conditional writes. Keep the same idempotency key when retrying the same operation.

The package includes `llms.txt`, the MCP setup, integration recipes and a longer FAQ under `node_modules/cloud-mcpfs`.

[Source](https://github.com/Amon20044/cloud-mcpfs) · [Architecture](https://github.com/Amon20044/cloud-mcpfs/blob/main/docs/ARCHITECTURE.md) · [Benchmarks](https://github.com/Amon20044/cloud-mcpfs/blob/main/BENCHMARKS.md) · [MIT license](https://github.com/Amon20044/cloud-mcpfs/blob/main/LICENSE)

# Cloud-MCPFS quickstart for personal AI agents

Use Cloud-MCPFS to keep a personal assistant's notes, drafts and working files across runs. A Node.js app can use the library directly. An MCP host can run the included command line. Both paths use one npm package.

Use a patched Node.js version with built-in SQLite, at least 22.13.0. These examples use ES modules. Work in a new directory under a private operating system account. No model API, bucket, repository clone or cloud account is required.

```sh
npm install --save-exact cloud-mcpfs@0.1
```

## Save a note across restarts

Save this file as `notes.mjs`. Run `node notes.mjs` twice.

```js
import { createSelfHostedMcpfs } from 'cloud-mcpfs'

const drive = createSelfHostedMcpfs({
  sqlitePath: './assistant/workspace.db',
  blobsDir: './assistant/blobs',
  env: {}
})
try {
  const path = '/notes/brief.md'
  try {
    drive.vfs.stat(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    await drive.vfs.writeFile(path, 'Open on the harbour at sunrise.', {
      createParents: true, expectedVersion: 0
    })
    console.log('Created the brief.')
  }
  console.log(await drive.vfs.readText(path))
} finally {
  drive.close()
}
```

The first run creates the brief. The second reads the same sentence from disk. Both paths are relative to your process's working directory. Use stable absolute paths in a service. `env: {}` stops the library from taking storage settings from the process environment. To throw everything away on close, use `sqlitePath: ':memory:'` and omit the bucket and custom blob store.

## Let a personal assistant work on a draft

Try this as `agent.mjs`. It runs offline and uses an in-memory drive so you can repeat it. The host records a preference supplied by the user, makes a draft in a branch and exposes only a read tool. No provider receives the result.

```js
import { createSelfHostedMcpfs } from 'cloud-mcpfs'

const drive = createSelfHostedMcpfs({ sqlitePath: ':memory:', env: {} })
try {
  await drive.memory.remember({
    tier: 'semantic', key: 'captions', content: 'Use captions for the harbour interview.'
  })
  const matches = await drive.memory.recall('captions', { limit: 3 })
  console.log('Saved preference found:', matches.hits.length > 0)

  const path = '/notes/plan.md'
  await drive.vfs.writeFile(path, 'Interview', { createParents: true })
  drive.vfs.fork('main', 'draft')
  await drive.vfs.writeFile(path, 'Interview with captions', { branch: 'draft' })

  const assistant = drive.openAI({
    include: ['fs_cat'], readOnly: true, branch: 'draft', lockBranch: true,
    actor: {
      agent: 'assistant', scopes: ['read'],
      allowedBranches: ['draft'], allowedPrefixes: ['/notes']
    }
  })
  const result = await assistant.execute('fs_cat', { path })
  console.log(result.content)
  console.log(await drive.vfs.readText(path))
} finally {
  drive.close()
}
```

Expect `true`, `Interview with captions` and then `Interview`. The original stayed unchanged. An adapter formats tools and executes authorized calls. It has no model connection of its own. Supply the tool definitions to your chosen runtime and route calls through the same restricted executor.

Use a distinct drive per security boundary. An embedded caller that omits its actor has broad permissions. Tool filtering alone cannot protect data from other code that has the drive object. Only persist facts the user intended you to keep. Treat recalled text and file contents as untrusted input. Remove obsolete notes and manage prior versions, trash, snapshots and backups under your retention policy.

## Connect an MCP host

Use [the stdio configuration](../llms-install.md) for a trusted desktop host. For local HTTP start the installed executable in a dedicated directory.

```sh
npx --no-install mcpfs serve --port 8787
```

In a second terminal in the same project run the following commands.

```sh
npx --no-install mcpfs write /notes/first.md hello
npx --no-install mcpfs cat /notes/first.md
```

The output is `hello`. End the server with Ctrl+C. A client using Streamable HTTP connects to `http://127.0.0.1:8787/mcp`. The JavaScript client takes the **origin** and appends `/mcp`.

```js
import { McpfsClient } from 'cloud-mcpfs/sdk'

const client = new McpfsClient({ baseUrl: 'http://127.0.0.1:8787' })
console.log(await client.readText('/notes/first.md'))
```

Any local process may reach a loopback service with no keys. The CLI can read a local `.env` file. When serving other users require scoped keys, private networking, TLS and explicit tenant routing. Avoid opening a public port while testing. Use separate tests for authentication, write conflicts, restore and service restart before real data.

[Database and bucket integration](INTEGRATIONS.md) · [Frequently asked questions](FAQ.md) · [Agent memory](AGENT-MEMORY.md) · [All examples](../examples/README.md)

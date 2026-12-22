# cloud-mcpfs/core

The Cloud MCPFS engine: a Linux/POSIX-style virtual filesystem for AI agents on SQLite, with copy-on-write branches, snapshots, version history, content-addressed chunks (FastCDC) in R2, S3 or local storage, layered search, agent memory and a 67-tool MCP server. No runtime dependencies.

Most apps want [`cloud-mcpfs/sdk`](https://www.npmjs.com/package/cloud-mcpfs), which wires this engine to a SQLite file and a bucket for you. Use core directly to embed the engine with your own storage adapters.

```bash
npm install --save-exact cloud-mcpfs@0.1
```

```ts
import { DatabaseSync } from "node:sqlite";
import { LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter, dispatchMcpTool } from "cloud-mcpfs/core";

const vfs = new LinuxVfsEngine({
  workspaceId: "demo",
  sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")),
  blobs: new MemoryBlobStore(),
});

await vfs.writeFile("/notes/plan.md", "# Plan\n", { createParents: true });
vfs.fork("main", "agent-01");
console.log(await dispatchMcpTool(vfs, "fs_cat", { path: "/notes/plan.md", branch: "agent-01" }));
```

Requires Node 22.13.0 or later. Full docs: <https://github.com/Amon20044/cloud-mcpfs#readme>. MIT licensed.

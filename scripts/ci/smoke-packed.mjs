#!/usr/bin/env node
// Installs the packed tarballs into an empty project, the way a user gets them from npm,
// and runs each package once: the engine, the SDK's self-hosted drive and client, and the
// `mcpfs` bin (stdio tools/list, then `serve` driven by the CLI's file commands).
// Usage: node scripts/ci/smoke-packed.mjs dist-pack
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const packDir = resolve(process.argv[2] ?? "dist-pack");
const tarballs = readdirSync(packDir).filter((f) => f.endsWith(".tgz")).map((f) => join(packDir, f));
if (tarballs.length !== 3) throw new Error(`expected 3 tarballs in ${packDir}, found ${tarballs.length}`);

const dir = mkdtempSync(join(tmpdir(), "mcpfs-consumer-"));
const node = (args, opts = {}) =>
  execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], { cwd: dir, encoding: "utf8", ...opts });
const bin = join(dir, "node_modules", "@cloud-mcpfs", "cli", "dist", "index.js");

try {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", ...tarballs], { cwd: dir, stdio: "inherit" });

  writeFileSync(
    join(dir, "smoke.mjs"),
    `import { DatabaseSync } from "node:sqlite";
import { LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter, dispatchMcpTool, MCP_TOOLS } from "@cloud-mcpfs/core";
import { McpfsClient } from "@cloud-mcpfs/sdk";
import { createSelfHostedMcpfs } from "@cloud-mcpfs/sdk/node";
const vfs = new LinuxVfsEngine({ workspaceId: "w", sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")), blobs: new MemoryBlobStore() });
await vfs.writeFile("/a.md", "hi", { createParents: true });
const cat = await dispatchMcpTool(vfs, "fs_cat", { path: "/a.md" });
if (cat.content !== "hi") throw new Error("core: fs_cat returned " + JSON.stringify(cat));
const drive = createSelfHostedMcpfs({ sqlitePath: ":memory:" });
if (drive.openAI().tools.length !== MCP_TOOLS.length) throw new Error("sdk: tool count differs");
if (typeof McpfsClient !== "function") throw new Error("sdk: McpfsClient missing");
console.log("core + sdk ok");
`,
  );
  process.stdout.write(node(["smoke.mjs"]));

  const list = node([bin, "stdio"], {
    input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
    env: { ...process.env, MCPFS_SQLITE_PATH: ":memory:" },
  });
  if (!list.includes('"fs_cat"')) throw new Error(`cli stdio: no tools in ${list.slice(0, 200)}`);
  console.log("cli stdio ok");

  const port = String(30_000 + Math.floor(Math.random() * 20_000));
  const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", bin, "serve", "--port", port], {
    cwd: dir,
    env: { ...process.env, MCPFS_SQLITE_PATH: join(dir, "ws.db") },
  });
  try {
    await new Promise((res, rej) => {
      let err = "";
      server.stderr.on("data", (d) => (err += d) && err.includes("listening") && res());
      server.once("exit", () => rej(new Error(err)));
    });
    const env = { ...process.env, MCPFS_URL: `http://127.0.0.1:${port}` };
    node([bin, "write", "/notes/a.md", "hello"], { env });
    const out = node([bin, "cat", "/notes/a.md"], { env });
    if (out !== "hello") throw new Error(`cli serve: cat gave ${JSON.stringify(out)}`);
    console.log("cli serve ok");
  } finally {
    server.kill();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

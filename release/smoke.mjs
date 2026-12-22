#!/usr/bin/env node
// Installs the combined npm package into an empty project, the way a user gets them from npm,
// and runs each package once: the engine, the SDK's self-hosted drive and client, and the
// `mcpfs` bin (stdio tools/list, then `serve` driven by the CLI's file commands).
// Usage: node release/smoke.mjs dist
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const packDir = resolve(process.argv[2] ?? "dist");
const tarballs = readdirSync(packDir).filter((f) => f.endsWith(".tgz")).map((f) => join(packDir, f));
if (tarballs.length !== 1) throw new Error(`expected one tarball in ${packDir}, found ${tarballs.length}`);

const cleanEnv = { PATH: process.env.PATH, HOME: tmpdir() };
const dir = mkdtempSync(join(tmpdir(), "mcpfs-consumer-"));
const node = (args, opts = {}) =>
  execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], { cwd: dir, env: cleanEnv, encoding: "utf8", timeout: 30000, ...opts });
const bin = join(dir, "node_modules", "cloud-mcpfs", "dist", "cli", "index.js");

try {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  execFileSync("npm", ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", ...tarballs], { cwd: dir, stdio: "inherit" });

  writeFileSync(
    join(dir, "smoke.mjs"),
    `import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter, dispatchMcpTool, MCP_TOOLS } from "cloud-mcpfs/core";
import { McpfsClient } from "cloud-mcpfs/sdk";
import { createSelfHostedMcpfs } from "cloud-mcpfs";
const vfs = new LinuxVfsEngine({ workspaceId: "w", sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")), blobs: new MemoryBlobStore() });
await vfs.writeFile("/a.md", "hi", { createParents: true });
const cat = await dispatchMcpTool(vfs, "fs_cat", { path: "/a.md" });
if (cat.content !== "hi") throw new Error("core: fs_cat returned " + JSON.stringify(cat));
const drive = createSelfHostedMcpfs({ sqlitePath: ":memory:", env: {} });
if (drive.openAI().tools.length !== MCP_TOOLS.length) throw new Error("sdk: tool count differs");
if (typeof McpfsClient !== "function") throw new Error("sdk: McpfsClient missing");
assert.equal(MCP_TOOLS.length, 67);
const manifest=JSON.parse(await (await import("node:fs/promises")).readFile("node_modules/cloud-mcpfs/package.json","utf8"));
assert.equal((await drive.handleMcp({jsonrpc:"2.0", id:1, method:"initialize"})).result.serverInfo.version, manifest.version);
assert.equal(manifest.dependencies, undefined);
assert.equal(manifest.optionalDependencies, undefined);
for(const file of ["llms.txt","llms-install.md","docs/QUICKSTART.md","docs/INTEGRATIONS.md","docs/FAQ.md"]){
  const text=await (await import("node:fs/promises")).readFile("node_modules/cloud-mcpfs/"+file,"utf8");
  assert.ok(text.includes("cloud-mcpfs"),file);
}
await drive.vfs.writeFile("/board/a", "original", { createParents: true });
drive.vfs.fork("main","edit");
await drive.vfs.writeFile("/board/a","revision",{ branch:"edit" });
assert.equal(await drive.vfs.readText("/board/a"),"original");
assert.equal(await drive.vfs.readText("/board/a",{branch:"edit"}),"revision");
const reader = drive.openAI({ include:["fs_cat"], readOnly:true, branch:"edit", lockBranch:true,
  actor:{agent:"reader",scopes:["read"],allowedBranches:["edit"],allowedPrefixes:["/board"]} });
assert.equal(reader.tools.length,1);
assert.equal((await reader.execute("fs_cat",{path:"/board/a",branch:"main"})).content,"revision");
await assert.rejects(reader.execute("fs_cat",{path:"/private"}));
await assert.rejects(reader.execute("fs_rm",{path:"/board/a"}));
await drive.memory.remember({tier:"semantic",key:"captions",content:"Use captions for the harbour interview."});
assert.ok((await drive.memory.recall("captions",{limit:3})).hits.length);
drive.close();
const disk = createSelfHostedMcpfs({ sqlitePath: "disk.db", env: {} });
const data = new Uint8Array(256 * 1024).fill(53);
await disk.vfs.writeFile("/source",data);
disk.close();
const reopened = createSelfHostedMcpfs({sqlitePath:"disk.db",env:{}});
assert.deepEqual(await reopened.vfs.readFile("/source"), data);
reopened.close();
console.log("core, SDK, 67 tools, branch isolation, disk reopen ok");
`,
  );
  process.stdout.write(node(["smoke.mjs"]));

  const marker = randomUUID();
  const rejected = spawnSync(process.execPath, [bin, "serve"], {
    cwd: dir, timeout: 5000, encoding: "utf8",
    env: { ...cleanEnv, MCPFS_SQLITE_PATH: ":memory:", MCPFS_API_KEYS: marker },
  });
  if (rejected.status !== 1 || !rejected.stderr.includes("MCPFS_API_KEYS") ||
      (rejected.stdout + rejected.stderr).includes(marker.slice(0, 12))) {
    throw Error("CLI must reject malformed credentials without reflecting their contents");
  }
  console.log("cli private diagnostics ok");

  const list = node([bin, "stdio"], {
    input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
    env: { ...cleanEnv, MCPFS_SQLITE_PATH: ":memory:" },
  });
  if (!list.includes('"fs_cat"')) throw new Error(`cli stdio: no tools in ${list.slice(0, 200)}`);
  console.log("cli stdio ok");

  const port = String(30_000 + Math.floor(Math.random() * 20_000));
  const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", bin, "serve", "--port", port], {
    cwd: dir,
    env: { ...cleanEnv, MCPFS_SQLITE_PATH: join(dir, "ws.db") },
  });
  try {
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error("CLI startup timeout")), 15000).unref();
      let err = "";
      server.stderr.on("data", (d) => (err += d) && err.includes("listening") && (clearTimeout(timer),res()));
      server.once("exit", () => rej(new Error(err)));
    });
    const env = { ...cleanEnv, MCPFS_URL: `http://127.0.0.1:${port}` };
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

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// ISS-07, end to end against the built CLI (`pnpm build` first; `pnpm check` does that).
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const WRITER = "sk_writer_0123456789";
const VIEWER = "sk_viewer_0123456789";

const running: { child: ChildProcess; dir: string }[] = [];
afterEach(() => {
  for (const r of running.splice(0)) {
    r.child.kill();
    rmSync(r.dir, { recursive: true, force: true });
  }
});

function start(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "mcpfs-serve-"));
  const port = String(20_000 + Math.floor(Math.random() * 20_000));
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "serve", "--port", port], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", MCPFS_SQLITE_PATH: join(dir, "ws.db"), MCPFS_BLOBS_DIR: join(dir, "blobs"), ...env },
  });
  running.push({ child, dir });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += String(d)));
  const exited = new Promise<number | null>((res) => child.once("exit", (code) => res(code)));
  // Rejects only if awaited: a test that expects the process to exit doesn't await it.
  const ready = () =>
    new Promise<void>((res, rej) => {
      if (stderr.includes("listening")) return res();
      child.stderr.on("data", () => stderr.includes("listening") && res());
      void exited.then(() => rej(new Error(stderr)));
    });
  return { url: `http://127.0.0.1:${port}`, ready, exited, stderr: () => stderr };
}

async function rpc(url: string, key: string | null, method: string, args: Record<string, unknown>) {
  const res = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: method, arguments: args } }),
  });
  const body = res.status === 200 ? ((await res.json()) as { error?: unknown; result?: { isError?: boolean } }) : null;
  return { status: res.status, body };
}

describe.skipIf(!existsSync(CLI))("mcpfs serve auth (ISS-07)", () => {
  it("refuses to listen on a public host without a key", async () => {
    const s = start({ MCPFS_HOST: "0.0.0.0" });
    expect(await s.exited).not.toBe(0);
    expect(s.stderr()).toMatch(/refusing to listen on 0\.0\.0\.0/);
  });

  it("checks keys and gives each key its own scopes", async () => {
    const s = start({ MCPFS_HOST: "127.0.0.1", MCPFS_API_KEYS: `ci:read+write:${WRITER}, viewer:read:${VIEWER}` });
    await s.ready();

    expect((await rpc(s.url, null, "fs_write", { path: "/a.txt", content: "x" })).status).toBe(401);
    expect((await rpc(s.url, "sk_wrong_0123456789", "fs_write", { path: "/a.txt", content: "x" })).status).toBe(401);

    const ok = await rpc(s.url, WRITER, "fs_write", { path: "/a.txt", content: "x" });
    expect(ok.status).toBe(200);
    expect(ok.body?.error ?? ok.body?.result?.isError).toBeFalsy();

    const denied = await rpc(s.url, VIEWER, "fs_write", { path: "/b.txt", content: "y" });
    expect(JSON.stringify(denied.body)).toMatch(/EACCES/);
    const read = await rpc(s.url, VIEWER, "fs_cat", { path: "/a.txt" });
    expect(JSON.stringify(read.body)).not.toMatch(/EACCES/);

    const health = await (await fetch(`${s.url}/health`)).json();
    expect(health).toEqual({ ok: true });
  });
});

import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CLI, startServe as start } from "./support/cli.ts";

// ISS-07, end to end against the built CLI (`pnpm build` first; `pnpm check` does that).
const WRITER = "sk_writer_0123456789";
const VIEWER = "sk_viewer_0123456789";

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

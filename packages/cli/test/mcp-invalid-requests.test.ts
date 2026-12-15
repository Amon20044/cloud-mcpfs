import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import { CLI, spawnCli, startServe } from "./support/cli.ts";

// ISS-28 end to end: one POST of `null` used to throw inside the request handler and
// stop `mcpfs serve`. Every malformed body must get an answer and the server must stay up.

async function post(url: string, body: string) {
  const res = await fetch(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe.skipIf(!existsSync(CLI))("mcpfs serve and stdio answer malformed MCP messages (ISS-28)", () => {
  it("serve answers null, scalars, bad JSON, empty batches and notifications, and stays up", async () => {
    const s = startServe({ MCPFS_HOST: "127.0.0.1" });
    await s.ready();

    expect(await post(s.url, "null")).toEqual({
      status: 200,
      body: { jsonrpc: "2.0", id: null, error: expect.objectContaining({ code: -32600 }) },
    });
    expect((await post(s.url, "17")).body.error.code).toBe(-32600);
    expect((await post(s.url, "[]")).body.error.code).toBe(-32600);
    const bad = await post(s.url, "{not json");
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe(-32700);
    expect(await post(s.url, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).toEqual({
      status: 202,
      body: null,
    });

    const ok = await post(s.url, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    expect(ok).toEqual({ status: 200, body: { jsonrpc: "2.0", id: 1, result: {} } });
    expect(s.child.exitCode).toBeNull();
  });

  it("stdio answers bad lines with JSON-RPC errors, skips notifications, and keeps reading", async () => {
    const p = spawnCli(["stdio"]);
    const lines = createInterface({ input: p.child.stdout! })[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await lines.next()).value as string);

    p.child.stdin!.write("null\n");
    expect((await next()).error.code).toBe(-32600);
    p.child.stdin!.write("{oops\n");
    expect((await next()).error.code).toBe(-32700);
    p.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    p.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" })}\n`);
    expect(await next()).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
    p.child.stdin!.end();
    expect(await p.exited).toBe(0);
  });
});

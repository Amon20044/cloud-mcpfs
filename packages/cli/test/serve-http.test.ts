import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { handleMcpMessage } from "@cloud-mcpfs/core";
import { createSelfHostedMcpfs } from "@cloud-mcpfs/sdk/node";
import { createMcpHttpHandler, positiveIntEnv, serveLimitsFromEnv, type McpHttpOptions } from "../src/http.ts";

// Request limits for `mcpfs serve`. The idea and the test cases follow PR #17 by Slayerp1.

const open = { isOpen: true, authenticate: async () => null };

/** A drive whose tool calls are counted, and which can be slowed or made to throw. */
function fakeDrive(opts: { delayMs?: number; throwOn?: string } = {}) {
  let calls = 0;
  let inFlight = 0;
  let peak = 0;
  const one = async (req: { id?: unknown; method: string }) => {
    calls++;
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.throwOn === req.method) throw new Error("boom");
      return { jsonrpc: "2.0" as const, id: (req.id ?? null) as string | number | null, result: { method: req.method } };
    } finally {
      inFlight--;
    }
  };
  const drive: McpHttpOptions["drive"] = {
    blobBackend: "memory",
    sqlitePath: ":memory:",
    async handleMcpMessage(body, _actor, limits) {
      if (Array.isArray(body) && body.length > (limits?.maxBatch ?? 100)) {
        return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "too big" } };
      }
      return handleMcpMessageWith(body, limits, one);
    },
  };
  return { drive, stats: () => ({ calls, peak }) };
}

/** A bounded batch runner like the core one, so the handler passes the limits through. */
async function handleMcpMessageWith(
  body: unknown,
  limits: { batchConcurrency?: number } | undefined,
  one: (req: { id?: unknown; method: string }) => Promise<unknown>,
) {
  const items = Array.isArray(body) ? body : [body];
  const limit = limits?.batchConcurrency ?? 8;
  const out: unknown[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await one(items[i] as { id?: unknown; method: string });
      }
    }),
  );
  return (Array.isArray(body) ? out : out[0]) as never;
}

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

async function start(opts: Omit<McpHttpOptions, "auth"> & { auth?: McpHttpOptions["auth"] }) {
  const logs: string[] = [];
  const handler = createMcpHttpHandler({ auth: open, log: (m) => logs.push(m), ...opts });
  server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  const post = async (body: string) => {
    const res = await fetch(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return { url, post, logs };
}

const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });

describe("mcpfs serve request handler", () => {
  it("answers bad JSON with -32700 and keeps serving", async () => {
    const { drive } = fakeDrive();
    const s = await start({ drive });
    const bad = await s.post("not json");
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe(-32700);
    expect((await s.post(JSON.stringify(ping(1)))).body).toEqual({ jsonrpc: "2.0", id: 1, result: { method: "ping" } });
  });

  it("refuses a body over the limit with 413, by Content-Length and while streaming, and keeps serving", async () => {
    const { drive, stats } = fakeDrive();
    const s = await start({ drive, maxBodyBytes: 1024 });
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(64 * 1024) } });
    const r = await s.post(big);
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe(-32600);

    // A chunked body has no Content-Length, so the limit is checked as it streams.
    const chunked = await fetch(`${s.url}/mcp`, {
      method: "POST",
      body: new ReadableStream({
        start(c) {
          for (let i = 0; i < 8; i++) c.enqueue(new TextEncoder().encode("x".repeat(512)));
          c.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect(chunked.status).toBe(413);
    expect(stats().calls).toBe(0);
    expect((await s.post(JSON.stringify(ping(2)))).status).toBe(200);
  });

  it("refuses an oversized batch whole, with no drive calls", async () => {
    const { drive, stats } = fakeDrive();
    const s = await start({ drive, maxBatch: 100 });
    const r = await s.post(JSON.stringify(Array.from({ length: 10_000 }, (_, i) => ping(i))));
    expect(r.body.error.code).toBe(-32600);
    expect(stats().calls).toBe(0);
  });

  it("runs an allowed batch with bounded concurrency and keeps the order", async () => {
    const { drive, stats } = fakeDrive({ delayMs: 5 });
    const s = await start({ drive, batchConcurrency: 3 });
    const r = await s.post(JSON.stringify(Array.from({ length: 20 }, (_, i) => ping(i))));
    expect(r.body.map((x: { id: number }) => x.id)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(stats().peak).toBeLessThanOrEqual(3);
    expect(stats().calls).toBe(20);
  });

  it("turns a drive failure into a -32603 answer with status 500 and a log line", async () => {
    const { drive } = fakeDrive({ throwOn: "boom" });
    const s = await start({ drive });
    const r = await s.post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "boom" }));
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
    expect(s.logs).toEqual(["mcpfs serve: internal error"]);
    expect((await s.post(JSON.stringify(ping(2)))).status).toBe(200);
  });

  it("keeps /health, the bearer check and 404 as before", async () => {
    const { drive } = fakeDrive();
    const s = await start({ drive, auth: { isOpen: false, authenticate: async () => null } });
    expect(await (await fetch(`${s.url}/health`)).json()).toEqual({ ok: true });
    expect((await s.post(JSON.stringify(ping(1)))).status).toBe(401);
    const s2 = await start({ drive });
    expect((await fetch(`${s2.url}/nope`)).status).toBe(404);
  });
});

describe("core batch limits", () => {
  it("handleMcpMessage refuses a batch over maxBatch before running any of it", async () => {
    const out = await handleMcpMessage({} as never, Array.from({ length: 5 }, (_, i) => ping(i)), undefined, { maxBatch: 4 });
    expect(out).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
  });

  it("handleMcpMessage runs a batch with a small concurrency and keeps the order", async () => {
    const drive = createSelfHostedMcpfs({ sqlitePath: ":memory:" });
    try {
      const out = (await drive.handleMcpMessage(
        Array.from({ length: 12 }, (_, i) => ping(i)),
        { agent: "t", scopes: ["read", "write", "admin"] },
        { batchConcurrency: 2 },
      )) as { id: number }[];
      expect(out.map((r) => r.id)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    } finally {
      drive.close();
    }
  });
});

describe("serve limits from the environment", () => {
  it("reads positive whole numbers and falls back when unset or empty", () => {
    expect(positiveIntEnv({}, "X", 7)).toBe(7);
    expect(positiveIntEnv({ X: "" }, "X", 7)).toBe(7);
    expect(positiveIntEnv({ X: " 12 " }, "X", 7)).toBe(12);
    expect(serveLimitsFromEnv({ MCPFS_MAX_BATCH: "5" })).toEqual({ maxBodyBytes: 16 * 1024 * 1024, maxBatch: 5, batchConcurrency: 8 });
  });

  it("stops startup on a malformed value, naming the variable", () => {
    for (const bad of ["0", "-3", "1.5", "abc", "1e400"]) {
      expect(() => positiveIntEnv({ MCPFS_MAX_BATCH: bad }, "MCPFS_MAX_BATCH", 100)).toThrow(/MCPFS_MAX_BATCH/);
    }
  });
});

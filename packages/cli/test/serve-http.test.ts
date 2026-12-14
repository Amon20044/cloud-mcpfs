import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpHttpHandler, type McpHttpDrive, positiveIntEnv } from "../src/http.ts";

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

function fakeDrive(handle: (req: { id?: unknown; method?: string }) => Promise<unknown>): McpHttpDrive {
  return {
    handleMcp: handle as McpHttpDrive["handleMcp"],
    blobBackend: "memory",
    sqlitePath: ":memory:",
  };
}

async function start(drive: McpHttpDrive, overrides: { maxBodyBytes?: number; maxBatch?: number; batchConcurrency?: number } = {}) {
  const errors: unknown[] = [];
  server = createServer(
    createMcpHttpHandler({
      drive,
      host: "127.0.0.1",
      port: 0,
      maxBodyBytes: overrides.maxBodyBytes ?? 1024,
      maxBatch: overrides.maxBatch ?? 100,
      batchConcurrency: overrides.batchConcurrency ?? 4,
      onError: (e) => errors.push(e),
    }),
  );
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { port, errors };
}

function post(port: number, body: string | Buffer, path = "/mcp"): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

const echo = fakeDrive(async (req) => ({ jsonrpc: "2.0", id: req.id ?? null, result: { method: req.method } }));

describe("mcpfs serve HTTP handler", () => {
  it("answers malformed JSON with a -32700 parse error and keeps serving", async () => {
    const { port } = await start(echo);
    const bad = await post(port, "not json");
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });

    const ok = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    expect(ok).toEqual({ status: 200, json: { jsonrpc: "2.0", id: 1, result: { method: "ping" } } });
  });

  it("answers non-object requests and empty batches with -32600", async () => {
    const { port } = await start(echo);
    for (const body of ["42", "null", '"x"', "[]", "[1, 2]"]) {
      const res = await post(port, body);
      expect(res.status, body).toBe(400);
      expect(res.json, body).toMatchObject({ error: { code: -32600 } });
    }
  });

  it("refuses a body over the limit with 413 and keeps serving", async () => {
    const { port } = await start(echo, { maxBodyBytes: 1024 });
    const big = await post(port, Buffer.alloc(64 * 1024, 0x20));
    expect(big.status).toBe(413);

    const ok = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
    expect(ok.status).toBe(200);
  });

  it("refuses a 10,000-call batch without running any of it", async () => {
    let calls = 0;
    const { port } = await start(
      fakeDrive(async () => {
        calls++;
        return {};
      }),
      { maxBodyBytes: 1024 * 1024, maxBatch: 100 },
    );
    const batch = JSON.stringify(Array.from({ length: 10_000 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" })));
    const res = await post(port, batch);
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ error: { code: -32600 } });
    expect(calls).toBe(0);
  });

  it("runs an allowed batch with bounded concurrency and keeps the order", async () => {
    let inFlight = 0;
    let peak = 0;
    const { port } = await start(
      fakeDrive(async (req) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return { id: req.id };
      }),
      { maxBodyBytes: 1024 * 1024, batchConcurrency: 3 },
    );
    const res = await post(port, JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "x" }))));
    expect(res.status).toBe(200);
    expect(res.json).toEqual(Array.from({ length: 20 }, (_, i) => ({ id: i })));
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("turns a failing drive call into a 500 and keeps serving", async () => {
    let fail = true;
    const { port, errors } = await start(
      fakeDrive(async () => {
        if (fail) throw new Error("boom");
        return { ok: true };
      }),
    );
    const res = await post(port, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x" }));
    expect(res.status).toBe(500);
    expect(res.json).toMatchObject({ error: { code: -32603 } });
    expect(errors).toHaveLength(1);

    fail = false;
    expect((await post(port, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "x" }))).status).toBe(200);
  });
});

describe("positiveIntEnv", () => {
  it("takes positive integers and falls back otherwise", () => {
    expect(positiveIntEnv("2048", 1)).toBe(2048);
    for (const v of [undefined, "", "0", "-5", "1.5", "abc"]) expect(positiveIntEnv(v, 7), String(v)).toBe(7);
  });
});

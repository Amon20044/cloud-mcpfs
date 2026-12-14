import type { IncomingMessage, ServerResponse } from "node:http";

type Scope = "read" | "write" | "admin";

export interface McpHttpDrive {
  handleMcp(req: never, actor: { agent: string; scopes: Scope[] }): Promise<unknown>;
  readonly blobBackend: string;
  readonly sqlitePath: string;
}

export interface McpHttpOptions {
  drive: McpHttpDrive;
  host: string;
  port: number;
  apiKey?: string;
  /** Largest request body accepted, in bytes. Larger bodies get 413 and are never buffered whole. */
  maxBodyBytes: number;
  /** Most JSON-RPC calls accepted in one batch. */
  maxBatch: number;
  /** Most calls of one batch that run at the same time. */
  batchConcurrency: number;
  onError?: (err: unknown) => void;
}

export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_BATCH = 100;
export const DEFAULT_BATCH_CONCURRENCY = 8;

/** A positive integer from the environment, or the fallback when it is unset or not one. */
export function positiveIntEnv(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

class BodyTooLarge extends Error {}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function rpcError(code: number, message: string) {
  return { jsonrpc: "2.0", id: null, error: { code, message } };
}

/**
 * Buffers the body up to `limit` bytes. Past the limit it stops keeping chunks and lets the rest drain,
 * so memory stays bounded and the client still receives the 413 (destroying the request instead would
 * reset the socket before the response is read).
 */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (c: Buffer | string) => {
      const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
      size += chunk.length;
      if (size > limit) {
        req.off("data", onData);
        chunks.length = 0;
        req.resume();
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", reject);
  });
}

/** Runs `fn` over `items` with at most `limit` calls in flight, keeping the results in order. */
async function mapBounded<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const isRequestObject = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The `mcpfs serve` request handler. It never rejects: a malformed body is a JSON-RPC error response,
 * and an unexpected failure is a 500, so one bad request cannot take the server down.
 */
export function createMcpHttpHandler(opts: McpHttpOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { drive, host, port, apiKey } = opts;
  return async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${host}:${port}`);
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true, mode: "self-hosted", blobBackend: drive.blobBackend, sqlitePath: drive.sqlitePath });
        return;
      }
      if (apiKey && req.headers.authorization !== `Bearer ${apiKey}`) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      if (url.pathname === "/mcp" && req.method === "POST") {
        let raw: Buffer;
        try {
          raw = await readBody(req, opts.maxBodyBytes);
        } catch (err) {
          if (!(err instanceof BodyTooLarge)) throw err;
          // The unread rest of the body drains and is dropped; close rather than reuse the connection
          sendJson(res, 413, rpcError(-32600, `Request body exceeds ${opts.maxBodyBytes} bytes`), { connection: "close" });
          return;
        }
        let body: unknown;
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          sendJson(res, 400, rpcError(-32700, "Parse error"));
          return;
        }
        if (Array.isArray(body) && (body.length === 0 || body.length > opts.maxBatch)) {
          const why = body.length === 0 ? "Empty batch" : `Batch exceeds ${opts.maxBatch} calls`;
          sendJson(res, 400, rpcError(-32600, why));
          return;
        }
        if (Array.isArray(body) ? !body.every(isRequestObject) : !isRequestObject(body)) {
          sendJson(res, 400, rpcError(-32600, "Invalid Request"));
          return;
        }
        const agent = String(req.headers["x-mcpfs-agent"] ?? "mcp-http");
        const actor = { agent, scopes: ["read", "write", "admin"] as Scope[] };
        const out = Array.isArray(body)
          ? await mapBounded(body, opts.batchConcurrency, (r) => drive.handleMcp(r as never, actor))
          : await drive.handleMcp(body as never, actor);
        sendJson(res, 200, out);
        return;
      }
      sendJson(res, 404, { error: "Not found. Use GET /health or POST /mcp" });
    } catch (err) {
      opts.onError?.(err);
      if (!res.headersSent) sendJson(res, 500, rpcError(-32603, "Internal error"));
      else res.destroy();
    }
  };
}

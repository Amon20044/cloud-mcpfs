import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DEFAULT_MCP_BATCH_CONCURRENCY,
  DEFAULT_MCP_MAX_BATCH,
  jsonRpcParseError,
  type ApiKeyAuthenticator,
  type SelfHostedMcpfs,
} from "@cloud-mcpfs/sdk/node";

/** Default cap on one POST /mcp body: 16 MiB. */
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

export interface McpHttpOptions {
  drive: Pick<SelfHostedMcpfs, "handleMcpMessage" | "blobBackend" | "sqlitePath">;
  auth: Pick<ApiKeyAuthenticator, "isOpen" | "authenticate">;
  /** Largest request body kept in memory; a bigger one gets 413. */
  maxBodyBytes?: number;
  /** Largest JSON-RPC batch; a bigger one is refused whole with -32600. */
  maxBatch?: number;
  /** Calls from one batch that run at the same time. */
  batchConcurrency?: number;
  /** Where internal errors are logged. Defaults to stderr. */
  log?: (message: string) => void;
}

/** The limits `mcpfs serve` reads from the environment, checked once at startup. */
export interface ServeLimits {
  maxBodyBytes: number;
  maxBatch: number;
  batchConcurrency: number;
}

/**
 * Reads a positive whole number from the environment. An unset or empty variable gives
 * the default; anything else that is not a positive integer stops startup with a
 * message that names the variable, so a typo never silently means "no limit".
 */
export function positiveIntEnv(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new RangeError(`${name} must be a positive whole number, got "${raw}"`);
  }
  return n;
}

export function serveLimitsFromEnv(env: Record<string, string | undefined>): ServeLimits {
  return {
    maxBodyBytes: positiveIntEnv(env, "MCPFS_MAX_BODY_BYTES", DEFAULT_MAX_BODY_BYTES),
    maxBatch: positiveIntEnv(env, "MCPFS_MAX_BATCH", DEFAULT_MCP_MAX_BATCH),
    batchConcurrency: positiveIntEnv(env, "MCPFS_BATCH_CONCURRENCY", DEFAULT_MCP_BATCH_CONCURRENCY),
  };
}

type BodyResult = { ok: true; body: Buffer } | { ok: false };

/**
 * Reads a request body up to `max` bytes. Past the limit it stops keeping chunks and
 * lets the rest drain, so memory stays bounded. It does not destroy the request: that
 * resets the socket before the client can read the 413.
 */
export function readBodyCapped(req: IncomingMessage, max: number): Promise<BodyResult> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) {
    req.resume();
    return new Promise((res) => {
      req.once("end", () => res({ ok: false }));
      req.once("error", () => res({ ok: false }));
    });
  }
  return new Promise((res, rej) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (c: Buffer | string) => {
      if (over) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      size += buf.length;
      if (size > max) {
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });
    req.once("end", () => res(over ? { ok: false } : { ok: true, body: Buffer.concat(chunks) }));
    req.once("error", rej);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

/**
 * The `mcpfs serve` request handler: GET /health and POST /mcp behind the bearer check.
 * The returned function never rejects. A failure becomes a JSON-RPC -32603 answer with
 * status 500 and a log line, so one bad request cannot stop the server.
 */
export function createMcpHttpHandler(opts: McpHttpOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { drive, auth } = opts;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const limits = {
    maxBatch: opts.maxBatch ?? DEFAULT_MCP_MAX_BATCH,
    batchConcurrency: opts.batchConcurrency ?? DEFAULT_MCP_BATCH_CONCURRENCY,
  };
  const log = opts.log ?? ((m: string) => console.error(m));

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const label = req.headers["x-mcpfs-agent"];
    const agentLabel = Array.isArray(label) ? label[0] : label;
    // With no keys (loopback or explicit opt-in) every caller is the local operator.
    const actor = auth.isOpen
      ? { agent: agentLabel ?? "mcp-http", scopes: ["read", "write", "admin"] as ("read" | "write" | "admin")[] }
      : await auth.authenticate(req.headers.authorization, agentLabel);
    if (url.pathname === "/health") {
      // Storage details only for authenticated callers.
      sendJson(res, 200, actor ? { ok: true, mode: "self-hosted", blobBackend: drive.blobBackend, sqlitePath: drive.sqlitePath } : { ok: true });
      return;
    }
    if (!actor) {
      req.resume();
      sendJson(res, 401, { error: "Unauthorized" }, { "www-authenticate": "Bearer" });
      return;
    }
    if (url.pathname === "/mcp" && req.method === "POST") {
      const read = await readBodyCapped(req, maxBodyBytes);
      if (!read.ok) {
        sendJson(res, 413, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: `Invalid Request: body exceeds ${maxBodyBytes} bytes` },
        });
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(read.body.toString("utf8"));
      } catch (err) {
        sendJson(res, 400, jsonRpcParseError(err instanceof Error ? err.message : undefined));
        return;
      }
      const out = await drive.handleMcpMessage(body, actor, limits);
      if (out === null) {
        // Only notifications: nothing to answer (MCP Streamable HTTP uses 202 Accepted).
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, out);
      return;
    }
    req.resume();
    sendJson(res, 404, { error: "Not found. Use GET /health or POST /mcp" });
  };

  return async (req, res) => {
    try {
      await handle(req, res);
    } catch (err) {
      log(`mcpfs serve: internal error: ${err instanceof Error ? err.stack : String(err)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
      } else {
        res.destroy();
      }
    }
  };
}

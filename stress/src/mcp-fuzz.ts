import { DatabaseSync } from "node:sqlite";
import {
  LinuxVfsEngine,
  MCP_TOOLS,
  MemoryBlobStore,
  NodeSqliteAdapter,
  handleMcpRequest,
  type JsonRpcRequest,
} from "../../packages/core/src/index.ts";
import { Finding, describe, type Features } from "./ops.ts";
import { Rng } from "./rng.ts";

/**
 * Protocol fuzzing: random JSON-RPC traffic straight into the MCP handler, the way a
 * buggy or hostile client would send it. The handler must always answer with a
 * well-formed JSON-RPC response and never throw.
 */

export interface McpFuzzStats {
  calls: number;
  results: number;
  errors: number;
  /** Responses where an internal exception (not a POSIX error) reached the client. */
  internalErrors: { tool: string; message: string }[];
}

const CALL_TIMEOUT_MS = 10_000;

export async function fuzzMcp(rng: Rng, calls: number, features: Features): Promise<McpFuzzStats> {
  const vfs = new LinuxVfsEngine({
    workspaceId: "mcp-fuzz",
    sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")),
    blobs: new MemoryBlobStore(),
  });
  // A little real content so reads, edits and searches have something to hit.
  vfs.mkdir("/src/app", { recursive: true });
  await vfs.writeFile("/src/app/main.ts", "export const answer = 42;\nconsole.log(answer);\n");
  await vfs.writeFile("/README.md", "# fuzz\nhello world\n");
  const paths = ["/", "/src", "/src/app", "/src/app/main.ts", "/README.md", "/missing.txt", "/src/../README.md", "relative.txt", "//double//slash", "/\u0000nul", "/" + "deep/".repeat(70) + "x"];

  const stats: McpFuzzStats = { calls: 0, results: 0, errors: 0, internalErrors: [] };

  const value = (schema: Record<string, unknown> | undefined, key: string): unknown => {
    const type = schema?.type;
    if (rng.bool(0.08)) return rng.pick([null, 0, -1, "", true, [], {}, "x".repeat(rng.int(1, 3000)), 1.5, 2 ** 31]);
    if (key === "path" || key === "from" || key === "to" || key === "src" || key === "dest" || key.endsWith("Path")) return rng.pick(paths);
    if (key === "branch") return rng.pick(["main", "nope", "", "a/b", "x".repeat(100)]);
    switch (type) {
      case "string":
        return rng.pick(["hello", "", "line1\nline2\n", "@@ -1 +1 @@\n-a\n+b\n", "π∑漢字", "a".repeat(rng.int(1, 500))]);
      case "number":
      case "integer":
        return rng.pick([0, 1, 2, 3, 10, -1, -100, 1_000_000, 1.5]);
      case "boolean":
        return rng.bool();
      case "array":
        return rng.bool(0.7) ? [value((schema?.items as Record<string, unknown>) ?? { type: "string" }, key)] : [];
      case "object":
        return rng.bool(0.5) ? {} : { a: 1 };
      default:
        return rng.pick(["x", 1, true, null]);
    }
  };

  for (let i = 0; i < calls; i++) {
    let req: unknown;
    const roll = rng.float();
    let toolName = "";
    if (roll < 0.8) {
      const tool = rng.bool(0.95) ? rng.pick(MCP_TOOLS) : { name: rng.pick(["fs_nope", "", "__proto__", "constructor"]), inputSchema: {} };
      toolName = tool.name;
      const props = ((tool.inputSchema as { properties?: Record<string, Record<string, unknown>> }).properties ?? {}) as Record<string, Record<string, unknown>>;
      const required = new Set(((tool.inputSchema as { required?: string[] }).required ?? []) as string[]);
      const args: Record<string, unknown> = {};
      for (const [k, s] of Object.entries(props)) {
        if (required.has(k) ? rng.bool(0.95) : rng.bool(0.4)) args[k] = value(s, k);
      }
      if (rng.bool(0.05)) args.unexpected = "extra";
      req = { jsonrpc: "2.0", id: rng.bool(0.9) ? i : `req-${i}`, method: "tools/call", params: { name: tool.name, arguments: rng.bool(0.97) ? args : rng.pick([null, "str", 5]) } };
    } else if (roll < (features.mcpEnvelope ? 0.88 : 1)) {
      const method = rng.pick(["initialize", "ping", "tools/list", "resources/list", "resources/read", "prompts/list", "nope/nope", ""]);
      req = { jsonrpc: "2.0", id: i, method, params: method === "resources/read" ? { uri: rng.pick(["mcpfs://w/main/README.md", "bad", "mcpfs://w/nope/x"]) } : undefined };
    } else {
      req = rng.pick<unknown>([null, [], 42, "string", {}, { id: i }, { method: 7, id: i }, { jsonrpc: "2.0", method: "tools/call", id: i, params: null }]);
    }

    stats.calls++;
    let res: unknown;
    try {
      res = await Promise.race([
        handleMcpRequest(vfs, req as JsonRpcRequest),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`no response after ${CALL_TIMEOUT_MS} ms`)), CALL_TIMEOUT_MS).unref()),
      ]);
    } catch (err) {
      throw new Finding("crash", `MCP handler threw on ${JSON.stringify(req).slice(0, 300)}: ${describe(err)}`);
    }

    const r = res as { jsonrpc?: unknown; id?: unknown; result?: { isError?: boolean }; error?: { code?: unknown; message?: unknown } };
    const sentId = typeof req === "object" && req !== null && !Array.isArray(req) ? ((req as { id?: unknown }).id ?? null) : null;
    if (!r || r.jsonrpc !== "2.0") throw new Finding("protocol", `response without jsonrpc "2.0" for ${JSON.stringify(req).slice(0, 200)}`);
    if (r.id !== sentId) throw new Finding("protocol", `response id ${JSON.stringify(r.id)} does not echo request id ${JSON.stringify(sentId)}`);
    if (("result" in r) === ("error" in r)) throw new Finding("protocol", `response must have exactly one of result or error: ${JSON.stringify(r).slice(0, 200)}`);
    if (r.error) {
      stats.errors++;
      if (!Number.isInteger(r.error.code) || typeof r.error.message !== "string") {
        throw new Finding("protocol", `malformed error object ${JSON.stringify(r.error).slice(0, 200)}`);
      }
      if (r.error.code === -32603) stats.internalErrors.push({ tool: toolName || "(method)", message: String(r.error.message).slice(0, 160) });
      const knownTool = MCP_TOOLS.some((t) => t.name === toolName);
      // MCP: a tool that runs and fails answers with result.isError; JSON-RPC errors are for protocol problems.
      if (features.mcpIsError && knownTool && ![-32602, -32603].includes(r.error.code as number)) {
        throw new Finding("protocol", `${toolName} failure sent as JSON-RPC error ${r.error.code} instead of a result with isError: ${String(r.error.message).slice(0, 120)}`);
      }
    } else {
      stats.results++;
    }
  }
  return stats;
}

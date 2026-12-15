import { describe, expect, it } from "vitest";
import { handleMcpMessage, handleMcpRequest, jsonRpcParseError, type JsonRpcResponse } from "../../src/index.ts";
import { createTestEngine } from "../support/engine.ts";

// ISS-28: handleMcpRequest read `req.id` before its try block, so a body of `null` (or
// any non-object) threw a TypeError. `mcpfs serve` did not catch it, and one POST took
// the server down. Malformed messages must be answered with JSON-RPC errors instead.

const actor = { agent: "t", scopes: ["read", "write", "admin"] as ("read" | "write" | "admin")[] };

function err(res: unknown) {
  return (res as JsonRpcResponse).error;
}

describe("malformed MCP messages are answered, never thrown (ISS-28)", () => {
  it.each([
    ["null", null],
    ["a number", 42],
    ["a string", "tools/list"],
    ["true", true],
  ])("answers %s with -32600 Invalid Request and id null", async (_label, body) => {
    const { vfs } = createTestEngine();
    const res = (await handleMcpMessage(vfs, body, actor)) as JsonRpcResponse;
    expect(res).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
  });

  it("handleMcpRequest itself no longer throws on null, for embedders that call it directly", async () => {
    const { vfs } = createTestEngine();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await handleMcpRequest(vfs, null as any, actor);
    expect(res.error?.code).toBe(-32600);
  });

  it.each([
    ["no jsonrpc", { id: 1, method: "ping" }, 1, -32600],
    ["wrong jsonrpc", { jsonrpc: "1.0", id: 1, method: "ping" }, 1, -32600],
    ["no method", { jsonrpc: "2.0", id: 2 }, 2, -32600],
    ["non-string method", { jsonrpc: "2.0", id: 3, method: 7 }, 3, -32600],
    ["object id", { jsonrpc: "2.0", id: { a: 1 }, method: "ping" }, null, -32600],
    ["scalar params", { jsonrpc: "2.0", id: 4, method: "tools/list", params: 5 }, 4, -32600],
    ["positional params", { jsonrpc: "2.0", id: 5, method: "tools/list", params: [1] }, 5, -32602],
  ])("rejects a request with %s and echoes a valid id", async (_label, body, id, code) => {
    const { vfs } = createTestEngine();
    const res = (await handleMcpMessage(vfs, body, actor)) as JsonRpcResponse;
    expect(res.id).toBe(id);
    expect(res.error?.code).toBe(code);
  });

  it("sends nothing back for a notification", async () => {
    const { vfs } = createTestEngine();
    expect(await handleMcpMessage(vfs, { jsonrpc: "2.0", method: "notifications/initialized" }, actor)).toBeNull();
  });

  it("answers each entry of a batch, skips notifications, and reports bad entries in place", async () => {
    const { vfs } = createTestEngine();
    const out = (await handleMcpMessage(
      vfs,
      [
        { jsonrpc: "2.0", id: "a", method: "ping" },
        null,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: "b", method: "nope" },
      ],
      actor,
    )) as JsonRpcResponse[];
    expect(out.map((r) => [r.id, r.error?.code ?? "ok"])).toEqual([
      ["a", "ok"],
      [null, -32600],
      ["b", -32601],
    ]);
  });

  it("answers an empty batch with one Invalid Request and a batch of notifications with nothing", async () => {
    const { vfs } = createTestEngine();
    expect(err(await handleMcpMessage(vfs, [], actor))?.code).toBe(-32600);
    expect(await handleMcpMessage(vfs, [{ jsonrpc: "2.0", method: "notifications/initialized" }], actor)).toBeNull();
  });

  it("still serves a normal tool call and keeps working after bad input", async () => {
    const { vfs } = createTestEngine();
    await handleMcpMessage(vfs, null, actor);
    await handleMcpMessage(vfs, [], actor);
    const res = (await handleMcpMessage(
      vfs,
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "fs_write", arguments: { path: "/a.txt", content: "hi" } } },
      actor,
    )) as JsonRpcResponse;
    expect(res.error).toBeUndefined();
    expect(await vfs.readText("/a.txt")).toBe("hi");
  });

  it("builds a parse error with id null", () => {
    expect(jsonRpcParseError("Unexpected token")).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error: Unexpected token" },
    });
  });
});

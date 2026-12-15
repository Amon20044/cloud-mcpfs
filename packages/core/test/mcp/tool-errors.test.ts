import { describe, expect, it } from "vitest";
import { handleMcpRequest, MCP_RESOURCE_NOT_FOUND, MCPFS_SERVER_ERROR, type JsonRpcResponse } from "../../src/index.ts";
import { createTestEngine } from "../support/engine.ts";

// ISS-16: a failed tool call was sent as a JSON-RPC error with code `-32000 - errno`.
// MCP clients turn protocol errors into exceptions the model never sees, so an agent
// that read a missing file got no feedback to correct itself. The codes also landed on
// numbers MCP gives other meanings: ENOENT became -32002, MCP's "resource not found",
// for every method. Tool failures are now `isError` results, and errors outside tools
// use one server-error code with the errno in `data`.

const actor = { agent: "t", scopes: ["read", "write", "admin"] as ("read" | "write" | "admin")[] };

function rpc(vfs: Parameters<typeof handleMcpRequest>[0], method: string, params: Record<string, unknown>, who = actor) {
  return handleMcpRequest(vfs, { jsonrpc: "2.0", id: 3, method, params }, who);
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent: Record<string, unknown> };

describe("tool failures are results the model can read (ISS-16)", () => {
  it("a missing file is an isError result carrying the errno, not a protocol error", async () => {
    const { vfs } = createTestEngine();
    const res = await rpc(vfs, "tools/call", { name: "fs_cat", arguments: { path: "/nope.txt" } });
    expect(res).not.toHaveProperty("error");
    expect(res.id).toBe(3);
    const result = res.result as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("ENOENT") }]);
    expect(result.structuredContent).toMatchObject({ code: "ENOENT", errno: 2, path: "/nope.txt" });
  });

  it.each([
    ["EISDIR", "fs_cat", { path: "/dir" }],
    ["ENOTEMPTY", "fs_rm", { path: "/dir" }],
    ["ENOTDIR", "fs_ls", { path: "/dir/f.txt" }],
  ])("%s from %s is an isError result", async (code, name, args) => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/dir/f.txt", "x", { actor, createParents: true });
    const res = await rpc(vfs, "tools/call", { name, arguments: args });
    expect((res.result as ToolResult).isError).toBe(true);
    expect((res.result as ToolResult).structuredContent.code).toBe(code);
  });

  it("a permission refusal is an isError result too", async () => {
    const { vfs } = createTestEngine();
    const res = await rpc(vfs, "tools/call", { name: "fs_write", arguments: { path: "/a", content: "x" } }, {
      agent: "viewer",
      scopes: ["read"],
    } as typeof actor);
    expect(res.result).toMatchObject({ isError: true, structuredContent: { code: "EACCES" } });
  });

  it("a successful call has no isError flag", async () => {
    const { vfs } = createTestEngine();
    const res = await rpc(vfs, "tools/call", { name: "fs_write", arguments: { path: "/a", content: "x" } });
    expect(res.result).not.toHaveProperty("isError");
  });

  it("an unknown tool stays a -32602 protocol error, since there is no tool to report a result for", async () => {
    const { vfs } = createTestEngine();
    const res = await rpc(vfs, "tools/call", { name: "fs_nope", arguments: {} });
    expect(res.error).toMatchObject({ code: -32602 });
    expect(res).not.toHaveProperty("result");
  });

  it("an unexpected server failure inside a tool stays a -32603 protocol error", async () => {
    const { vfs } = createTestEngine();
    vfs.statfs = () => {
      throw new Error("disk on fire");
    };
    const res = await rpc(vfs, "tools/call", { name: "fs_statfs", arguments: {} });
    expect(res.error).toMatchObject({ code: -32603, message: "disk on fire" });
  });
});

describe("errors outside tool calls use codes that mean what they say", () => {
  it("resources/read of a missing file is MCP's -32002 resource not found", async () => {
    const { vfs } = createTestEngine();
    const res = await rpc(vfs, "resources/read", { uri: `mcpfs://${vfs.workspaceId}/main/missing.md` });
    expect(MCP_RESOURCE_NOT_FOUND).toBe(-32002);
    expect(res.error).toMatchObject({ code: -32002, data: { code: "ENOENT", errno: 2 } });
  });

  it("any other filesystem error is -32000 with the errno in data, never -32000 minus errno", async () => {
    const { vfs } = createTestEngine();
    const res = await rpc(vfs, "resources/read", { uri: "not-an-mcpfs-uri" });
    expect(MCPFS_SERVER_ERROR).toBe(-32000);
    // This used to be -32022 (EINVAL = 22).
    expect(res.error).toMatchObject({ code: -32000, data: { code: "EINVAL", errno: 22 } });
  });

  it("a directory read as a resource is -32000 EISDIR, not -32021", async () => {
    const { vfs } = createTestEngine();
    await vfs.mkdir("/d", { actor });
    const res = await rpc(vfs, "resources/read", { uri: `mcpfs://${vfs.workspaceId}/main/d` });
    expect(res.error).toMatchObject({ code: -32000, data: { code: "EISDIR" } });
  });
});

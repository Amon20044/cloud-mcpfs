import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  handleMcpRequest,
  LinuxVfsEngine,
  McpInvalidParamsError,
  MemoryBlobStore,
  NodeSqliteAdapter,
  PosixError,
} from "../../core/src/index.ts";
import { McpfsClient, toAnthropicTools } from "../src/index.ts";

// ISS-16: tool failures now arrive as `isError` results. McpfsClient.mcpCall used to
// return whatever came back, so a remote ENOENT would have looked like a success. It now
// rebuilds the same error a local call throws.

function clientFor(vfs: LinuxVfsEngine) {
  const actor = { agent: "remote", scopes: ["read", "write", "admin"] as ("read" | "write" | "admin")[] };
  const fetchImpl = (async (_url: string, init: { body: string }) =>
    Response.json(await handleMcpRequest(vfs, JSON.parse(init.body), actor))) as unknown as typeof fetch;
  return new McpfsClient({ baseUrl: "http://mcpfs.test", workspace: "w", fetchImpl });
}

function makeVfs() {
  return new LinuxVfsEngine({
    workspaceId: "w",
    sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")),
    blobs: new MemoryBlobStore(),
  });
}

describe("McpfsClient.mcpCall rebuilds tool errors (ISS-16)", () => {
  it("throws a PosixError with the same code, errno and path as a local call", async () => {
    const client = clientFor(makeVfs());
    const err = await client.mcpCall("fs_cat", { path: "/missing.txt" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PosixError);
    expect(err).toMatchObject({ code: "ENOENT", errno: 2, path: "/missing.txt" });
    // Not "ENOENT: ENOENT: ..." and not the path twice.
    expect((err as Error).message).toMatch(/^ENOENT: [^:]+ '\/missing\.txt'$/);
  });

  it("throws McpInvalidParamsError with the issues for bad arguments", async () => {
    const client = clientFor(makeVfs());
    const err = await client.mcpCall("fs_audit", { limit: 2.5 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpInvalidParamsError);
    expect((err as McpInvalidParamsError).issues).toEqual([{ path: "arguments.limit", message: "must be an integer, got 2.5" }]);
  });

  it("throws on protocol errors such as an unknown tool", async () => {
    const client = clientFor(makeVfs());
    await expect(client.mcpCall("fs_nope", {})).rejects.toThrow("Unknown tool");
  });

  it("returns structured content on success", async () => {
    const vfs = makeVfs();
    const client = clientFor(vfs);
    await client.mcpCall("fs_write", { path: "/a.txt", content: "hi" });
    expect(await client.mcpCall("fs_cat", { path: "/a.txt" })).toMatchObject({ content: "hi" });
  });

  it("remote adapters report the failure to the model as an error result", async () => {
    const anthropic = toAnthropicTools(clientFor(makeVfs()));
    const out = await anthropic.handleToolUse({ id: "t1", name: "fs_cat", input: { path: "/missing.txt" } });
    expect(out).toMatchObject({ is_error: true, content: expect.stringContaining("ENOENT") });
  });
});

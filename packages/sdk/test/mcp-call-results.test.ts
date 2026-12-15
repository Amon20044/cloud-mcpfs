import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { handleMcpRequest, LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter } from "../../core/src/index.ts";
import { createToolExecutor, McpfsClient } from "../src/index.ts";

// ISS-30: list results now travel as { items: [...] } and plain values as { value }, because MCP
// requires structuredContent to be an object. McpfsClient.mcpCall unwraps them, so a remote call
// returns the same value as the same call against a local engine. Before, a remote fs_read
// returned { value: "..." } where the local call returned the string.

const actor = { agent: "remote", scopes: ["read", "write", "admin"] as ("read" | "write" | "admin")[] };

function setup() {
  const vfs = new LinuxVfsEngine({
    workspaceId: "w",
    sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")),
    blobs: new MemoryBlobStore(),
  });
  const fetchImpl = (async (_url: string, init: { body: string }) =>
    Response.json(await handleMcpRequest(vfs, JSON.parse(init.body), actor))) as unknown as typeof fetch;
  const client = new McpfsClient({ baseUrl: "http://mcpfs.test", workspace: "w", fetchImpl });
  return { vfs, client, local: createToolExecutor(vfs, { actor }), remote: createToolExecutor(client) };
}

describe("remote and local tool calls return the same value (ISS-30)", () => {
  it.each([
    ["fs_ls", { path: "/notes" }],
    ["fs_find", { rootPath: "/", pattern: "*.md" }],
    ["fs_read", { path: "/notes/a.md" }],
    ["fs_stat", { path: "/notes/a.md" }],
    ["memory_list", {}],
  ] as [string, Record<string, unknown>][])("%s", async (name, args) => {
    const { vfs, local, remote } = setup();
    await vfs.writeFile("/notes/a.md", "hello\n", { createParents: true });
    const [l, r] = [await local(name, args), await remote(name, args)];
    expect(r).toEqual(JSON.parse(JSON.stringify(l)));
  });

  it("mcpCall returns a list as an array and fs_read as a string", async () => {
    const { vfs, client } = setup();
    await vfs.writeFile("/notes/a.md", "hello\n", { createParents: true });
    const entries = await client.mcpCall<{ name: string }[]>("fs_ls", { path: "/notes" });
    expect(entries.map((e) => e.name)).toEqual(["a.md"]);
    expect(await client.mcpCall("fs_read", { path: "/notes/a.md" })).toBe("hello\n");
  });
});

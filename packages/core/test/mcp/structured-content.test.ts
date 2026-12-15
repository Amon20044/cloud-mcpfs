import { describe, expect, it } from "vitest";
import { handleMcpRequest, MCPFS_WRAPPED_META, unwrapToolResult, type McpToolResult } from "../../src/index.ts";
import { createTestEngine } from "../support/engine.ts";

// ISS-30: MCP says `structuredContent` is a JSON object. List tools (fs_ls, fs_find, fs_grep,
// memory_list, fs_audit and others) sent a bare array there, which strict clients reject as an
// invalid CallToolResult, so the call fails even though the tool worked.

const actor = { agent: "t", scopes: ["read", "write", "admin"] as ("read" | "write" | "admin")[] };

async function callTool(vfs: Parameters<typeof handleMcpRequest>[0], name: string, args: Record<string, unknown> = {}) {
  const res = await handleMcpRequest(vfs, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, actor);
  expect(res.error).toBeUndefined();
  const result = res.result as McpToolResult & { isError?: boolean };
  expect(result.isError).toBeUndefined();
  return result;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function seeded() {
  const { vfs } = createTestEngine();
  await vfs.writeFile("/docs/a.md", "alpha line\nbeta line\n", { createParents: true });
  await vfs.writeFile("/docs/b.md", "gamma\n", { createParents: true });
  await vfs.writeFile("/docs/a.md", "alpha line v2\nbeta line\n");
  await vfs.writeFile("/tmp/old.txt", "old", { createParents: true });
  vfs.trash("/tmp/old.txt");
  return vfs;
}

const LIST_CALLS: [string, Record<string, unknown>][] = [
  ["fs_ls", { path: "/docs" }],
  ["fs_find", { rootPath: "/", pattern: "*.md" }],
  ["fs_grep", { pattern: "line", rootPath: "/docs" }],
  ["fs_list_versions", { path: "/docs/a.md" }],
  ["fs_list_trash", {}],
  ["fs_batch_read", { paths: ["/docs/a.md", "/docs/b.md"] }],
  ["fs_audit", { limit: 3 }],
];

describe("structuredContent is always an object (ISS-30)", () => {
  it.each(LIST_CALLS)("%s puts its list under items and says so in _meta", async (name, args) => {
    const vfs = await seeded();
    const result = await callTool(vfs, name, args);
    expect(isPlainObject(result.structuredContent)).toBe(true);
    expect(Array.isArray(result.structuredContent.items)).toBe(true);
    expect((result.structuredContent.items as unknown[]).length).toBeGreaterThan(0);
    expect(result._meta).toEqual({ [MCPFS_WRAPPED_META]: "items" });
    // The text block carries the same list for clients that read only text.
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent.items);
  });

  it("fs_read puts the text under value, and the text block is the text itself", async () => {
    const vfs = await seeded();
    const result = await callTool(vfs, "fs_read", { path: "/docs/b.md" });
    expect(result.structuredContent).toEqual({ value: "gamma\n" });
    expect(result._meta).toEqual({ [MCPFS_WRAPPED_META]: "value" });
    expect(result.content[0]!.text).toBe("gamma\n");
  });

  it("an object result is sent as it is, with no _meta", async () => {
    const vfs = await seeded();
    const result = await callTool(vfs, "fs_stat", { path: "/docs/a.md" });
    expect(result.structuredContent).toMatchObject({ type: "file" });
    expect(result._meta).toBeUndefined();
  });

  it("memory_list returns an object even when there are no memories", async () => {
    const { vfs } = createTestEngine();
    const result = await callTool(vfs, "memory_list", {});
    expect(isPlainObject(result.structuredContent)).toBe(true);
    expect(unwrapToolResult(result)).toEqual([]);
  });

  it("every tool in tools/list that succeeds here returns an object", async () => {
    const vfs = await seeded();
    const list = await handleMcpRequest(vfs, { jsonrpc: "2.0", id: 2, method: "tools/list" }, actor);
    const names = (list.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    const calls = new Map(LIST_CALLS);
    for (const name of ["fs_read", "fs_cat", "fs_head", "fs_tail", "fs_wc", "fs_tree", "fs_du", "fs_statfs", "memory_list"]) {
      calls.set(name, name.startsWith("fs_") && !["fs_tree", "fs_du", "fs_statfs"].includes(name) ? { path: "/docs/a.md" } : {});
    }
    for (const [name, args] of calls) {
      expect(names).toContain(name);
      const result = await callTool(vfs, name, args);
      expect(isPlainObject(result.structuredContent), name).toBe(true);
    }
  });

  it("unwrapToolResult gives back what the tool returned, and passes unwrapped results through", () => {
    expect(unwrapToolResult({ structuredContent: { items: [1, 2] }, _meta: { [MCPFS_WRAPPED_META]: "items" } })).toEqual([1, 2]);
    expect(unwrapToolResult({ structuredContent: { value: null }, _meta: { [MCPFS_WRAPPED_META]: "value" } })).toBeNull();
    // A result that merely has an `items` key is not unwrapped without the marker.
    expect(unwrapToolResult({ structuredContent: { items: [1] } })).toEqual({ items: [1] });
    expect(unwrapToolResult({ content: [{ text: "plain" }] })).toBe("plain");
  });
});

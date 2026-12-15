import { describe, expect, it } from "vitest";
import {
  checkToolArgs,
  clampLimit,
  dispatchMcpTool,
  handleMcpRequest,
  MCP_TOOLS,
  McpInvalidParamsError,
  type JsonRpcResponse,
  type ToolArgIssue,
} from "../../src/index.ts";
import { createTestEngine } from "../support/engine.ts";

// ISS-29: tool arguments were read with `typeof` guards and String()/Number() casts and
// never checked against the tool's own inputSchema. A string `limit` was silently
// ignored, `path: 5` wrote `/5`, and a fractional `limit` reached SQLite as `LIMIT 2.5`
// and came back as a -32603 "datatype mismatch". Every call is now checked against the
// schema first. Bad arguments come back as a tool result with isError: true (MCP's
// "tool execution error", SEP-1303, see ISS-16) listing every problem, so the model can
// read it and fix the call; an unknown tool is still a -32602 protocol error.

const actor = { agent: "t", scopes: ["read", "write", "admin"] as ("read" | "write" | "admin")[] };

async function call(vfs: Parameters<typeof handleMcpRequest>[0], name: unknown, args?: unknown): Promise<JsonRpcResponse> {
  const params: Record<string, unknown> = { name };
  if (args !== undefined) params.arguments = args;
  return handleMcpRequest(vfs, { jsonrpc: "2.0", id: 7, method: "tools/call", params }, actor);
}

function issues(res: JsonRpcResponse): ToolArgIssue[] {
  expect(res.error).toBeUndefined();
  const result = res.result as { isError?: boolean; content: { text: string }[]; structuredContent: { issues: ToolArgIssue[] } };
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).toMatch(/^Invalid arguments for tool/);
  return result.structuredContent.issues;
}

async function engineWithHistory() {
  const t = createTestEngine();
  await t.vfs.writeFile("/a.txt", "1\n2\n3\n", { actor });
  await t.vfs.writeFile("/a.txt", "1\n2\n3\n4\n", { actor });
  t.vfs.trash("/a.txt", { actor });
  return t;
}

describe("MCP tool arguments are checked against the tool's schema (ISS-29)", () => {
  it.each([
    ["fs_audit", { limit: 2.5 }],
    ["fs_list_trash", { limit: 1.5 }],
    ["fs_list_versions", { path: "/a.txt", limit: 0.5 }],
    ["memory_recall", { query: "x", limit: 3.7 }],
  ])("%s with a fractional limit is refused before it reaches SQLite", async (tool, args) => {
    const { vfs } = await engineWithHistory();
    const res = await call(vfs, tool, args);
    expect(issues(res)).toEqual([{ path: "arguments.limit", message: expect.stringContaining("must be an integer") }]);
    expect(JSON.stringify(res)).not.toMatch(/datatype mismatch/);
  });

  it("a string limit is rejected instead of silently ignored", async () => {
    const { vfs } = await engineWithHistory();
    const res = await call(vfs, "fs_audit", { limit: "1" });
    expect(issues(res)).toEqual([{ path: "arguments.limit", message: "must be an integer, got a string" }]);
  });

  it("a number where a string belongs is rejected, and nothing is written", async () => {
    const { vfs } = createTestEngine();
    const res = await call(vfs, "fs_write", { path: 5, content: 6 });
    expect(issues(res).map((i) => i.path)).toEqual(["arguments.path", "arguments.content"]);
    expect(() => vfs.stat("/5", { actor })).toThrow(/ENOENT/);
  });

  it("every problem in a call is listed at once, with missing required arguments named", async () => {
    const { vfs } = createTestEngine();
    const res = await call(vfs, "fs_edit_lines", { path: "/a.txt", startLine: -1, endLine: "2" });
    expect(issues(res)).toEqual([
      { path: "arguments.replacement", message: "is required" },
      { path: "arguments.startLine", message: "must be >= 0, got -1" },
      { path: "arguments.endLine", message: "must be an integer, got a string" },
    ]);
  });

  it("nested array items are checked, and a bad item stops the whole batch before any write", async () => {
    const { vfs } = createTestEngine();
    const res = await call(vfs, "fs_batch_write", {
      files: [
        { path: "/ok.txt", content: "fine" },
        { path: 7, content: "bad" },
        { path: "/m.txt", content: "x", mode: 99999 },
      ],
    });
    expect(issues(res)).toEqual([
      { path: "arguments.files[1].path", message: "must be a string, got 7" },
      { path: "arguments.files[2].mode", message: "must be <= 4095, got 99999" },
    ]);
    expect(() => vfs.stat("/ok.txt", { actor })).toThrow(/ENOENT/);
  });

  it("enum values are enforced", async () => {
    const { vfs } = createTestEngine();
    const res = await call(vfs, "memory_remember", { tier: "forever", key: "k", content: "c" });
    expect(issues(res)).toEqual([
      { path: "arguments.tier", message: 'must be one of "episodic", "semantic", "procedural", "working"' },
    ]);
  });

  it.each([
    ["a string", "/a.txt"],
    ["an array", ["/a.txt"]],
    ["a number", 42],
  ])("arguments that are %s instead of an object are refused", async (_label, args) => {
    const { vfs } = createTestEngine();
    const res = await call(vfs, "fs_cat", args);
    expect(issues(res)[0]).toMatchObject({ path: "arguments", message: expect.stringContaining("must be an object") });
  });

  it("arguments: null counts as no arguments, so required ones are reported missing", async () => {
    const { vfs } = createTestEngine();
    const res = await call(vfs, "fs_cat", null);
    expect(issues(res)).toEqual([{ path: "arguments.path", message: "is required" }]);
  });

  it("an unknown tool or a missing tool name is -32602, not a filesystem errno", async () => {
    const { vfs } = createTestEngine();
    const unknown = await call(vfs, "fs_nope", {});
    expect(unknown.error).toMatchObject({ code: -32602, message: "Unknown tool: 'fs_nope'" });
    const noName = await handleMcpRequest(vfs, { jsonrpc: "2.0", id: 8, method: "tools/call", params: {} }, actor);
    expect(noName.error?.code).toBe(-32602);
    const numericName = await call(vfs, 42, {});
    expect(numericName.error?.code).toBe(-32602);
  });

  it("valid calls still work, a missing arguments object counts as {}, and unlisted extra properties are allowed", async () => {
    const { vfs } = await engineWithHistory();
    const audit = await call(vfs, "fs_audit", { limit: 2 });
    expect(audit.error).toBeUndefined();
    expect((audit.result as { structuredContent: { items: unknown[] } }).structuredContent.items).toHaveLength(2);
    // SDK adapters add `branch` to every call, including tools whose schema has no branch.
    const fork = await call(vfs, "fs_fork", { newBranch: "exp", branch: "main" });
    expect(fork.error).toBeUndefined();
    const statfs = await call(vfs, "fs_statfs");
    expect(statfs.error).toBeUndefined();
  });

  it("dispatchMcpTool, which the SDK adapters call directly, enforces the same contract", async () => {
    const { vfs } = createTestEngine();
    await expect(dispatchMcpTool(vfs, "fs_audit", { limit: 2.5 }, actor)).rejects.toBeInstanceOf(McpInvalidParamsError);
    await expect(dispatchMcpTool(vfs, "fs_nope", {}, actor)).rejects.toThrow("Unknown tool");
  });
});

describe("tool schemas are a contract clients can rely on", () => {
  it("every integer-valued argument is advertised as an integer with a floor", () => {
    const numeric: string[] = [];
    for (const tool of MCP_TOOLS) {
      const props = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string; minimum?: number }>;
      for (const [key, p] of Object.entries(props)) {
        if (p.type === "number" || p.type === "integer") numeric.push(`${tool.name}.${key}:${p.type}`);
        if (p.type === "integer") expect(p.minimum, `${tool.name}.${key}`).toBeTypeOf("number");
      }
    }
    // Only memory confidence is a real fraction; everything else counts lines, bytes, rows or versions.
    expect(numeric.filter((n) => n.endsWith(":number")).sort()).toEqual([
      "memory_remember.confidence:number",
      "memory_supersede.confidence:number",
    ]);
  });

  it("every required argument is a declared property", () => {
    for (const tool of MCP_TOOLS) {
      const props = Object.keys((tool.inputSchema.properties ?? {}) as object);
      for (const r of (tool.inputSchema.required ?? []) as string[]) expect(props, `${tool.name} requires ${r}`).toContain(r);
    }
  });

  it("checkToolArgs returns the arguments unchanged when they pass", () => {
    const args = { path: "/x", startLine: 1, endLine: 2, extra: true };
    const schema = MCP_TOOLS.find((t) => t.name === "fs_cat")!.inputSchema;
    expect(checkToolArgs("fs_cat", schema, args)).toBe(args);
  });
});

describe("engine limits are whole numbers before they reach SQL", () => {
  it("auditLog, listTrash and listVersions accept fractional, NaN and infinite limits from SDK callers", async () => {
    const { vfs } = await engineWithHistory();
    expect(() => vfs.auditLog({ limit: 2.5 })).not.toThrow();
    expect(vfs.auditLog({ limit: 2.5 })).toHaveLength(2);
    expect(vfs.listTrash({ limit: Number.NaN, actor })).toHaveLength(1);
    await vfs.writeFile("/b.txt", "v1", { actor });
    await vfs.writeFile("/b.txt", "v2", { actor });
    expect(vfs.listVersions("/b.txt", { limit: Number.POSITIVE_INFINITY, actor })).toHaveLength(2);
    expect(vfs.listVersions("/b.txt", { limit: 1.9, actor })).toHaveLength(1);
  });

  it.each([
    [2.9, 2],
    [0, 1],
    [-5, 1],
    [Number.NaN, 20],
    [Number.POSITIVE_INFINITY, 20],
    [undefined, 20],
    [500, 100],
  ])("clampLimit(%s) is %s", (value, want) => {
    expect(clampLimit(value, 20, 100)).toBe(want);
  });
});

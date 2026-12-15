import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { handleMcpRequest, LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter } from "../src/index.ts";

describe("MCP JSON-RPC 2.0 Protocol & Per-Agent RBAC", () => {
  it("completes initialize, tools/list, tools/call, resources/list, resources/read, and audit log", async () => {
    const db = new DatabaseSync(":memory:");
    const vfs = new LinuxVfsEngine({
      workspaceId: "mcp-ws",
      sql: new NodeSqliteAdapter(db),
      blobs: new MemoryBlobStore(),
    });
    const actor = { agent: "coder-agent", scopes: ["read", "write"] as ("read" | "write")[] };

    const init = await handleMcpRequest(vfs, { jsonrpc: "2.0", id: 1, method: "initialize" }, actor);
    expect((init.result as { protocolVersion: string }).protocolVersion).toBe("2025-03-26");

    const tools = await handleMcpRequest(vfs, { jsonrpc: "2.0", id: 2, method: "tools/list" }, actor);
    const toolList = (tools.result as { tools: { name: string; annotations?: { readOnlyHint: boolean } }[] }).tools;
    expect(toolList.length).toBeGreaterThanOrEqual(50);
    expect(toolList.find((t) => t.name === "fs_cat")?.annotations?.readOnlyHint).toBe(true);
    expect(toolList.find((t) => t.name === "fs_write")?.annotations?.readOnlyHint).toBe(false);

    const prompts = await handleMcpRequest(vfs, { jsonrpc: "2.0", id: 20, method: "prompts/list" }, actor);
    expect((prompts.result as { prompts: unknown[] }).prompts).toEqual([]);

    const wr = await handleMcpRequest(
      vfs,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "fs_write", arguments: { path: "/notes/plan.md", content: "# MCPFS Plan\nWorks!" } },
      },
      actor,
    );
    expect(wr.error).toBeUndefined();

    const rd = await handleMcpRequest(
      vfs,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "fs_read", arguments: { path: "/notes/plan.md" } },
      },
      actor,
    );
    expect((rd.result as { content: { text: string }[] }).content[0]!.text).toContain("MCPFS Plan");

    const resList = await handleMcpRequest(vfs, { jsonrpc: "2.0", id: 5, method: "resources/list" }, actor);
    expect((resList.result as { resources: { uri: string }[] }).resources[0]!.uri).toBe("mcpfs://mcp-ws/main/notes/plan.md");

    const resRead = await handleMcpRequest(
      vfs,
      { jsonrpc: "2.0", id: 6, method: "resources/read", params: { uri: "mcpfs://mcp-ws/main/notes/plan.md" } },
      actor,
    );
    expect((resRead.result as { contents: { text: string }[] }).contents[0]!.text).toContain("Works!");

    // Enforce RBAC: read-only agent cannot write; prefix-jailed agent cannot escape
    const reader = { agent: "readonly-bot", scopes: ["read"] as ("read")[] };
    const denied = await handleMcpRequest(
      vfs,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "fs_write", arguments: { path: "/notes/plan.md", content: "hack" } },
      },
      reader,
    );
    // ISS-16: a refused tool call is a result the model can read, not a protocol error.
    expect(denied.error).toBeUndefined();
    expect(denied.result).toMatchObject({ isError: true, structuredContent: { code: "EACCES" } });

    const jailed = { agent: "sandboxed-bot", scopes: ["read", "write"] as ("read" | "write")[], allowedPrefixes: ["/sandbox"] };
    const jailErr = await handleMcpRequest(
      vfs,
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "fs_read", arguments: { path: "/notes/plan.md" } },
      },
      jailed,
    );
    expect(jailErr.result).toMatchObject({ isError: true, structuredContent: { code: "EACCES" } });

    expect(vfs.auditLog({ agent: "coder-agent" }).length).toBeGreaterThan(0);
  });
});

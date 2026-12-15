import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter } from "../../core/src/index.ts";
import {
  toAnthropicTools,
  toLangChainTools,
  toMcpServerConfig,
  toOpenAITools,
  toVercelAITools,
} from "../src/index.ts";

function makeVfs() {
  return new LinuxVfsEngine({
    workspaceId: "adapter-test",
    sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")),
    blobs: new MemoryBlobStore(),
  });
}

describe("Framework-agnostic tool-calling adapters (OpenAI, Anthropic, Vercel AI, LangChain, MCP)", () => {
  it("executes identical filesystem + line-copy + memory tools across OpenAI, Anthropic, Vercel AI, and LangChain shapes", async () => {
    const vfs = makeVfs();

    // 1. OpenAI / DeepSeek / OpenCode adapter
    const openai = toOpenAITools(vfs, { namePrefix: "ws_" });
    expect(openai.tools.length).toBeGreaterThan(30);
    expect(openai.tools[0]!.type).toBe("function");
    expect(openai.tools.some((t) => t.function.name === "ws_fs_copy_lines")).toBe(true);

    const wRes = await openai.handleToolCall({
      id: "call_1",
      function: {
        name: "ws_fs_write",
        arguments: JSON.stringify({ path: "/app.ts", content: "a\nb\nc\nd\ne" }),
      },
    });
    expect(wRes.role).toBe("tool");
    expect(wRes.tool_call_id).toBe("call_1");

    // 2. Anthropic Claude adapter
    const claude = toAnthropicTools(vfs, { include: ["fs_copy_lines", "fs_cat", "fs_search_occurrences"] });
    expect(claude.tools.length).toBe(3);
    const cpRes = await claude.handleToolUse({
      id: "toolu_1",
      name: "fs_copy_lines",
      input: { srcPath: "/app.ts", dstPath: "/slice.ts", startLine: 2, endLine: 4 },
    });
    expect(cpRes.type).toBe("tool_result");
    expect(cpRes.content).toContain("copiedLines");

    // 3. Vercel AI SDK adapter (read-only mode blocks writes!)
    const vercelRo = toVercelAITools(vfs, { readOnly: true });
    expect(vercelRo.fs_write).toBeUndefined();
    expect(vercelRo.fs_cat).toBeDefined();
    const catOut = (await vercelRo.fs_cat!.execute({ path: "/slice.ts", numberLines: true })) as { content: string };
    expect(catOut.content).toContain("1 | b");
    expect(catOut.content).toContain("3 | d");

    // 4. LangChain / LangGraph adapter
    const lc = toLangChainTools(vfs, { categories: ["memory"] });
    expect(lc.length).toBeGreaterThanOrEqual(4);
    const remTool = lc.find((t) => t.name === "memory_remember")!;
    const memOut = await remTool.func({ tier: "semantic", key: "lang", content: "TypeScript strict mode preferred" });
    expect(memOut).toContain("semantic");

    // 5. MCP client config generator
    const cfg = toMcpServerConfig({
      baseUrl: "https://mcpfs.example.com",
      workspace: "my-agent",
      apiKey: "secret",
      agent: "claude-code",
    });
    expect(cfg.mcpServers.mcpfs!.url).toBe("https://mcpfs.example.com/mcp?workspace=my-agent");
  });
});

describe("adapters check tool arguments against the advertised schema (ISS-29)", () => {
  it("a model that sends a wrong type gets an error naming the argument, and nothing runs", async () => {
    const vfs = makeVfs();
    const anthropic = toAnthropicTools(vfs);
    const bad = await anthropic.handleToolUse({ id: "tu_1", name: "fs_write", input: { path: "/x.txt", content: 42 } });
    expect(bad.is_error).toBe(true);
    expect(bad.content).toContain("arguments.content must be a string, got 42");
    expect(() => vfs.stat("/x.txt")).toThrow(/ENOENT/);

    const openai = toOpenAITools(vfs);
    const frac = await openai.handleToolCall({ id: "c1", function: { name: "fs_audit", arguments: '{"limit":2.5}' } });
    expect(JSON.parse(frac.content).error).toContain("arguments.limit must be an integer, got 2.5");
  });

  it("advertised schemas mark counts as integers, so models are told up front", () => {
    const vfs = makeVfs();
    const tool = toOpenAITools(vfs).tools.find((t) => t.function.name === "fs_cat")!;
    const props = tool.function.parameters.properties as Record<string, { type: string; minimum?: number }>;
    expect(props.startLine).toMatchObject({ type: "integer", minimum: 0 });
  });
});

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

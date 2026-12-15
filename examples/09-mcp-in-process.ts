/**
 * 09 · MCP JSON-RPC, in process
 *
 * Every MCPFS feature is an MCP tool. `handleMcp` answers JSON-RPC requests
 * directly, so you can mount it in any HTTP framework, queue or test without
 * running a server.
 *
 *   pnpm start 09-mcp-in-process.ts
 */
import type { JsonRpcRequest } from "@cloud-mcpfs/core";
import { expect, openDrive, show, step, title } from "./_shared/drive.ts";

const drive = openDrive();
let nextId = 1;
const rpc = (method: string, params?: Record<string, unknown>) =>
  drive.handleMcp({ jsonrpc: "2.0", id: nextId++, method, params } as JsonRpcRequest, { agent: "docs-example", scopes: ["read", "write"] });

title("09 · MCP JSON-RPC, in process");

step("initialize");
const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "example", version: "1.0.0" } });
show("server", (init.result as { serverInfo: unknown }).serverInfo);

step("tools/list, grouped by category");
const { tools } = (await rpc("tools/list")).result as { tools: { name: string; category?: string }[] };
const byCategory: Record<string, number> = {};
for (const t of tools) byCategory[t.name.split("_")[0]!] = (byCategory[t.name.split("_")[0]!] ?? 0) + 1;
show("tools", { total: tools.length, byPrefix: byCategory });

step("tools/call: write, edit, read");
await rpc("tools/call", { name: "fs_write", arguments: { path: "/hello.md", content: "Hello, world\n" } });
await rpc("tools/call", { name: "fs_edit", arguments: { path: "/hello.md", oldString: "world", newString: "MCP" } });
const cat = await rpc("tools/call", { name: "fs_cat", arguments: { path: "/hello.md" } });
const result = cat.result as { content: { type: string; text: string }[]; structuredContent: { content: string } };
show("text content", result.content[0]?.text);
show("structuredContent.content", result.structuredContent.content);

// MCP asks servers to report tool failures as results with isError: true, so the
// model can read them. MCPFS still answers with a JSON-RPC error; that gap is ISS-16.
step("A failed tool call (today a JSON-RPC error with a POSIX code)");
const missing = await rpc("tools/call", { name: "fs_cat", arguments: { path: "/nope.md" } });
show("missing file", missing.error ?? missing.result);

expect(tools.length >= 50, "tool catalog listed");
expect(result.structuredContent.content.includes("Hello, MCP"), "edit applied over MCP");
drive.close();

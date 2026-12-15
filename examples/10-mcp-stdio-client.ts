/**
 * 10 · MCP over stdio with the official MCP SDK
 *
 * `mcpfs stdio` is what Claude Desktop, Claude Code, Cursor and other MCP hosts
 * launch. This example launches it the same way, with the official
 * @modelcontextprotocol/sdk client, and prints the host config to copy.
 *
 * Needs the CLI built once from the repo root: `pnpm build`.
 *
 *   pnpm start 10-mcp-stdio-client.ts
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { expect, show, step, title } from "./_shared/drive.ts";

const cli = fileURLToPath(new URL("../packages/cli/dist/index.js", import.meta.url));

title("10 · MCP over stdio");

step("Config for an MCP host (claude_desktop_config.json, .cursor/mcp.json, ...)");
show("mcpServers", {
  mcpServers: {
    mcpfs: {
      command: "node",
      args: [cli, "stdio"],
      env: { MCPFS_SQLITE_PATH: "/absolute/path/.mcpfs/workspace.db", MCPFS_BLOBS_DIR: "/absolute/path/.mcpfs/blobs" },
    },
  },
});

step("Launch it and connect");
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [cli, "stdio"],
  // An in-memory workspace keeps this example from writing to disk.
  env: { ...(process.env as Record<string, string>), MCPFS_SQLITE_PATH: ":memory:", MCPFS_AGENT: "stdio-example" },
  stderr: "ignore",
});
const client = new Client({ name: "mcpfs-example", version: "1.0.0" });
await client.connect(transport);
show("server", client.getServerVersion());

step("List tools and call a few");
const { tools } = await client.listTools();
show("tools", `${tools.length} tools, e.g. ${tools.slice(0, 4).map((t) => t.name).join(", ")}`);
await client.callTool({ name: "fs_write", arguments: { path: "/plan.md", content: "1. stdio works\n", createParents: true } });
await client.callTool({ name: "fs_append", arguments: { path: "/plan.md", content: "2. so does append\n" } });
const cat = await client.callTool({ name: "fs_cat", arguments: { path: "/plan.md" } });
const text = (cat.structuredContent as { content: string }).content;
show("fs_cat", text);

await client.close();
expect(text.includes("so does append"), "round trip over stdio");

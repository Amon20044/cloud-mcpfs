/**
 * 11 · MCP over HTTP with `mcpfs serve`
 *
 * Run the self-hosted server and talk to it with the official MCP SDK's
 * Streamable HTTP client. Without keys the server listens on 127.0.0.1 only;
 * set MCPFS_API_KEY before you expose it anywhere else.
 *
 * Needs the CLI built once from the repo root: `pnpm build`.
 *
 *   pnpm start 11-mcp-http-serve.ts
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, note, show, step, title } from "./_shared/drive.ts";

const cli = fileURLToPath(new URL("../packages/cli/dist/index.js", import.meta.url));

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as { port: number };
  probe.close();
  return port;
}

title("11 · MCP over HTTP");

step("Start `mcpfs serve` on a free local port");
const port = await freePort();
const server = spawn(process.execPath, [cli, "serve", "--port", String(port)], {
  env: { ...process.env, MCPFS_SQLITE_PATH: ":memory:" },
  stdio: ["ignore", "ignore", "pipe"],
});
await new Promise<void>((resolve, reject) => {
  server.stderr!.on("data", (chunk) => String(chunk).includes("listening") && resolve());
  server.once("exit", (code) => reject(new Error(`mcpfs serve exited with ${code}`)));
});
const base = `http://127.0.0.1:${port}`;
show("health", await (await fetch(`${base}/health`)).json());

try {
  step("Connect with the Streamable HTTP transport");
  const client = new Client({ name: "mcpfs-http-example", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { "x-mcpfs-agent": "http-example" } },
    }),
  );
  show("tools", (await client.listTools()).tools.length);

  step("Write two files, then search them");
  await client.callTool({ name: "fs_write", arguments: { path: "/kb/rate-limits.md", content: "The API allows 100 requests per minute.\n", createParents: true } });
  await client.callTool({ name: "fs_write", arguments: { path: "/kb/retries.md", content: "Retry 429 responses with backoff.\n", createParents: true } });
  const search = await client.callTool({ name: "fs_search", arguments: { query: "requests per minute", cwd: "/kb" } });
  const hits = (search.structuredContent as { hits: { path: string }[] }).hits;
  show("fs_search", hits.map((h) => h.path));
  const tree = await client.callTool({ name: "fs_tree", arguments: { path: "/kb" } });
  show("fs_tree", (tree.structuredContent as { value?: string }).value ?? tree.structuredContent);

  note("Tools that return a list (fs_ls, fs_find, fs_diff, memory_list...) fail the SDK's result check today, because MCP wants structuredContent to be an object. Tracked as ISS-30.");

  await client.close();
  expect(hits[0]?.path === "/kb/rate-limits.md", "search over HTTP");
} finally {
  server.kill();
}

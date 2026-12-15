/**
 * 12 · Talking to a deployed Worker
 *
 * Everything in the other examples also works against the Cloudflare Worker
 * (R2 for chunks, a Durable Object per workspace): `McpfsClient` speaks its
 * HTTP API, `createPosixFs` wraps it in an `fs.promises`-style object, every
 * tool adapter accepts the client in place of a local drive, and
 * `toMcpServerConfig` prints the block to paste into an MCP host.
 *
 * The Worker answers 503 until API keys are configured:
 *   wrangler secret put MCPFS_API_KEYS      # comma-separated, each at least 16 characters
 * For local `wrangler dev` only, MCPFS_INSECURE_NO_AUTH=1 turns auth off.
 *
 *   MCPFS_URL=https://mcpfs.<you>.workers.dev MCPFS_API_KEY=… pnpm start 12-worker-client.ts
 *
 * Without MCPFS_URL the example prints the config it would use and exits.
 * Note: the client talks to the Worker's /v1 API. `mcpfs serve` only offers
 * /mcp, so use an MCP client for it (see 11-mcp-http-serve.ts).
 */
import { createPosixFs, McpfsClient, toMcpServerConfig, toOpenAITools } from "@cloud-mcpfs/sdk";
import { expect, note, show, step, title } from "./_shared/drive.ts";

const baseUrl = process.env.MCPFS_URL;
const apiKey = process.env.MCPFS_API_KEY;
const workspace = process.env.MCPFS_WORKSPACE ?? "examples";

title("12 · Talking to a deployed Worker");

step("MCP host config for this workspace");
show(
  "paste into your MCP host",
  toMcpServerConfig({ baseUrl: baseUrl ?? "https://mcpfs.example.workers.dev", workspace, apiKey: "<MCPFS_API_KEY>", agent: "my-agent" }),
);

if (!baseUrl) {
  note("MCPFS_URL is not set, so the live part is skipped. Set MCPFS_URL and MCPFS_API_KEY to run it.");
  process.exit(0);
}

const client = new McpfsClient({ baseUrl, apiKey, workspace, agent: "examples" });
const run = `examples/${Date.now().toString(36)}`;

step(`Work on a throwaway branch: ${run}`);
await client.fork(run);
const onRun = client.onBranch(run);
await onRun.writeFile("/hello/worker.md", "Written over HTTP to R2 + a Durable Object.\n", { createParents: true });
show("cat", (await onRun.cat("/hello/worker.md")).content);

step("The same branch through an fs.promises-style adapter");
const fsp = createPosixFs(onRun);
await fsp.appendFile("/hello/worker.md", "Appended through createPosixFs.\n");
show("readdir /hello", await fsp.readdir("/hello"));

step("Tool adapters accept the client too");
const tools = toOpenAITools(client, { readOnly: true, branch: run, lockBranch: true });
show("OpenAI tools over HTTP", `${tools.tools.length} read-only tools`);
const msg = await tools.handleToolCall({ id: "1", function: { name: "fs_cat", arguments: JSON.stringify({ path: "/hello/worker.md" }) } });
show("fs_cat via tool call", JSON.parse(msg.content).content);

expect((await onRun.readText("/hello/worker.md")).includes("createPosixFs"), "round trip through the Worker");
note(`Branch ${run} is left on the Worker; delete it when you're done.`);

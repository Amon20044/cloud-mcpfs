#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { McpfsClient } from "@cloud-mcpfs/sdk";
import {
  ApiKeyAuthenticator,
  apiKeysFromEnv,
  checkServerAuth,
  createSelfHostedMcpfs,
  jsonRpcParseError,
  loadDotEnv,
} from "@cloud-mcpfs/sdk/node";

function usage(): void {
  console.log(`Cloud MCPFS CLI — Self-Hosted Linux VFS & AI Agent Drive (SQLite + R2/S3)

Self-Hosted Server Modes (zero hosted backend required; reads .env / R2_* / S3_*):
  stdio                         Run MCP JSON-RPC 2.0 server over stdin/stdout (Claude, Cursor, T3)
  serve [--port 8787]           Run self-hosted Streamable HTTP /mcp server locally or in Docker

Remote/HTTP Client Env:
  MCPFS_URL       Self-hosted server URL (default: http://127.0.0.1:8787)
  MCPFS_WORKSPACE Workspace name (default: default)
  MCPFS_BRANCH    Branch name (default: main)
  MCPFS_API_KEY   Bearer token (the client sends it; the server accepts it with every scope)

Server Auth Env (serve):
  MCPFS_API_KEYS  Named keys with scopes: name:read+write:secret, viewer:read:secret2 (or a JSON array)
  MCPFS_INSECURE_NO_AUTH=1  Allow serving without keys on a non-loopback MCPFS_HOST

Commands:
  ls [path]                     List directory entries (ls -l style)
  cat <path>                    Read file to stdout
  write <path> <text|@file>     Write text or local file to remote path
  mkdir <path>                  Create directory recursively
  rm [-r] <path>                Remove file or directory
  mv <from> <to>                Atomic POSIX rename
  cp <from> <to>                O(1) Copy-on-Write file copy
  stat <path>                   Inspect inode metadata
  tree [path]                   Render ASCII directory tree
  grep <pattern> [root]         Search workspace files
  find [root] [glob]            Find files/directories
  fork <newBranch> [from]       O(1) CoW workspace branch fork
  branches                      List branches
  snapshot <name> [msg]         O(1) immutable snapshot
  restore <name>                Roll back branch to snapshot
  diff <from> <to>              Diff two branches or snapshots
  merge <source> [target]       Three-way path-level merge
  statfs                        Storage & CAS deduplication stats (admin key)
  gc [graceMs]                  Run deferred orphan garbage collection`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
    return;
  }

  if (cmd === "stdio") {
    loadDotEnv(".env");
    loadDotEnv(".env.local");
    const drive = createSelfHostedMcpfs();
    const actor = { agent: process.env.MCPFS_AGENT ?? "mcp-stdio", scopes: ["read", "write", "admin"] as ("read" | "write" | "admin")[] };
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let body: unknown;
      try {
        body = JSON.parse(trimmed);
      } catch (err) {
        process.stdout.write(`${JSON.stringify(jsonRpcParseError(err instanceof Error ? err.message : undefined))}\n`);
        continue;
      }
      try {
        // Notifications (no id) get no response; malformed messages get a JSON-RPC error.
        const res = await drive.handleMcpMessage(body, actor);
        if (res !== null) process.stdout.write(`${JSON.stringify(res)}\n`);
      } catch (err) {
        // handleMcpMessage answers bad input itself; this is a bug, so say so and keep serving.
        process.stderr.write(`mcpfs stdio: internal error: ${err instanceof Error ? err.stack : String(err)}\n`);
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } })}\n`,
        );
      }
    }
    drive.close();
    return;
  }

  if (cmd === "serve") {
    loadDotEnv(".env");
    loadDotEnv(".env.local");
    const portIdx = args.indexOf("--port");
    const port = portIdx > 0 && args[portIdx + 1] ? Number(args[portIdx + 1]) : Number(process.env.MCPFS_PORT ?? 8787);
    const host = process.env.MCPFS_HOST ?? "127.0.0.1";
    // Fail before opening anything if the key config is wrong or the server would be open to the network.
    const auth = new ApiKeyAuthenticator(apiKeysFromEnv(process.env));
    const warning = checkServerAuth({ host, auth, allowNoAuth: process.env.MCPFS_INSECURE_NO_AUTH === "1" });
    if (warning) console.error(`warning: ${warning}`);
    const drive = createSelfHostedMcpfs();

    const sendJson = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    const handle = async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      const url = new URL(req.url ?? "/", `http://${host}:${port}`);
      const label = req.headers["x-mcpfs-agent"];
      const agentLabel = Array.isArray(label) ? label[0] : label;
      // With no keys (loopback or explicit opt-in) every caller is the local operator.
      const actor = auth.isOpen
        ? { agent: agentLabel ?? "mcp-http", scopes: ["read", "write", "admin"] as ("read" | "write" | "admin")[] }
        : await auth.authenticate(req.headers.authorization, agentLabel);
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        // Storage details only for authenticated callers.
        res.end(JSON.stringify(actor ? { ok: true, mode: "self-hosted", blobBackend: drive.blobBackend, sqlitePath: drive.sqlitePath } : { ok: true }));
        return;
      }
      if (!actor) {
        res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      if (url.pathname === "/mcp" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch (err) {
          sendJson(res, 400, jsonRpcParseError(err instanceof Error ? err.message : undefined));
          return;
        }
        const out = await drive.handleMcpMessage(body, actor);
        if (out === null) {
          // Only notifications: nothing to answer (MCP Streamable HTTP uses 202 Accepted).
          res.writeHead(202);
          res.end();
          return;
        }
        sendJson(res, 200, out);
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found. Use GET /health or POST /mcp" }));
    };

    const server = createServer((req, res) => {
      // One bad request must never stop the server: every failure becomes a response.
      handle(req, res).catch((err) => {
        console.error(`mcpfs serve: internal error: ${err instanceof Error ? err.stack : String(err)}`);
        if (!res.headersSent) sendJson(res, 500, { error: "Internal error" });
        else res.destroy();
      });
    });

    server.listen(port, host, () => {
      console.error(`Cloud-MCPFS self-hosted MCP server listening on http://${host}:${port}/mcp (blobs: ${drive.blobBackend}, sqlite: ${drive.sqlitePath})`);
    });
    return;
  }

  const client = new McpfsClient({
    baseUrl: process.env.MCPFS_URL ?? "http://127.0.0.1:8787",
    workspace: process.env.MCPFS_WORKSPACE ?? "default",
    branch: process.env.MCPFS_BRANCH ?? "main",
    apiKey: process.env.MCPFS_API_KEY,
    agent: process.env.MCPFS_AGENT ?? "mcpfs-cli",
  });

  switch (cmd) {
    case "ls": {
      const entries = await client.readdir(args[1] ?? "/");
      for (const e of entries) {
        console.log(`${e.modeString}  ${String(e.size).padStart(9)}  ino:${String(e.ino).padEnd(5)}  ${e.name}`);
      }
      break;
    }
    case "cat": {
      const rangeFlag = args.indexOf("--lines");
      const numFlag = args.includes("-n");
      if (rangeFlag > 0 && args[rangeFlag + 1]) {
        const [s, e] = args[rangeFlag + 1]!.split(":").map(Number);
        const res = await client.cat(args[1]!, { startLine: s, endLine: e, numberLines: numFlag });
        console.log(res.content);
      } else {
        process.stdout.write(await client.readText(args[1]!));
      }
      break;
    }
    case "head": {
      const res = await client.head(args[1]!, args[2] ? Number(args[2]) : 20, { numberLines: args.includes("-n") });
      console.log(res.content);
      break;
    }
    case "tail": {
      const res = await client.tail(args[1]!, args[2] ? Number(args[2]) : 20, { numberLines: args.includes("-n") });
      console.log(res.content);
      break;
    }
    case "wc":
      console.log(JSON.stringify(await client.wc(args[1]!), null, 2));
      break;
    case "touch":
      console.log(JSON.stringify(await client.touch(args[1]!), null, 2));
      break;
    case "copy-lines": {
      const [s, e] = (args[3] ?? "1:1").split(":").map(Number);
      console.log(JSON.stringify(await client.copyLines(args[1]!, args[2]!, { startLine: s!, endLine: e!, insertMode: (args[4] as "overwrite" | "append" | "insert") ?? "overwrite" }), null, 2));
      break;
    }
    case "occurrences":
      console.log(JSON.stringify(await client.searchOccurrences(args[1]!, { path: args[2] }), null, 2));
      break;
    case "search":
      console.log(JSON.stringify(await client.search(args[1]!, { cwd: args[2] ?? "/" }), null, 2));
      break;
    case "du":
      console.log(JSON.stringify(await client.du(args[1] ?? "/"), null, 2));
      break;
    case "write": {
      const target = args[1]!;
      const raw = args[2] ?? "";
      const payload = raw.startsWith("@") ? readFileSync(raw.slice(1)) : raw;
      console.log(JSON.stringify(await client.writeFile(target, payload), null, 2));
      break;
    }
    case "mkdir":
      console.log(JSON.stringify(await client.mkdir(args[1]!, { recursive: true }), null, 2));
      break;
    case "rm": {
      const rec = args[1] === "-r" || args[1] === "-rf";
      const target = rec ? args[2]! : args[1]!;
      await client.rm(target, { recursive: rec, force: args[1] === "-rf" });
      console.log(`removed ${target}`);
      break;
    }
    case "mv":
      await client.rename(args[1]!, args[2]!);
      console.log(`${args[1]} -> ${args[2]}`);
      break;
    case "cp":
      console.log(JSON.stringify(await client.copyFile(args[1]!, args[2]!), null, 2));
      break;
    case "stat":
      console.log(JSON.stringify(await client.stat(args[1]!), null, 2));
      break;
    case "tree":
      console.log(await client.tree(args[1] ?? "/"));
      break;
    case "grep": {
      const matches = await client.grep(args[1]!, { rootPath: args[2] ?? "/" });
      for (const m of matches) console.log(`${m.path}:${m.line}:${m.column}: ${m.text}`);
      break;
    }
    case "find": {
      const found = await client.find(args[1] ?? "/", { pattern: args[2] });
      for (const f of found) console.log(f.path);
      break;
    }
    case "fork":
      console.log(JSON.stringify(await client.fork(args[1]!, args[2]), null, 2));
      break;
    case "branches":
      console.log(JSON.stringify(await client.listBranches(), null, 2));
      break;
    case "snapshot":
      console.log(JSON.stringify(await client.snapshot(args[1]!, { message: args.slice(2).join(" ") }), null, 2));
      break;
    case "restore":
      console.log(JSON.stringify(await client.restore(args[1]!), null, 2));
      break;
    case "diff":
      console.log(JSON.stringify(await client.diff(args[1]!, args[2]!), null, 2));
      break;
    case "merge":
      console.log(JSON.stringify(await client.merge(args[1]!, args[2]), null, 2));
      break;
    case "statfs":
      console.log(JSON.stringify(await client.statfs(), null, 2));
      break;
    case "gc":
      console.log(JSON.stringify(await client.gc(args[1] ? Number(args[1]) : undefined), null, 2));
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      usage();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

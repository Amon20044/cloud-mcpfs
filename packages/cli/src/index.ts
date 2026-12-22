#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { McpfsClient } from "@cloud-mcpfs/sdk";
import { createMcpHttpHandler, serveLimitsFromEnv } from "./http.ts";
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
  MCPFS_MAX_BODY_BYTES      Largest POST /mcp body; bigger gets 413 (default 16777216)
  MCPFS_MAX_BATCH           Largest JSON-RPC batch; bigger is refused whole (default 100)
  MCPFS_BATCH_CONCURRENCY   Calls from one batch run at the same time (default 8)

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
    const { maxBatch, batchConcurrency } = serveLimitsFromEnv(process.env);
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
        const res = await drive.handleMcpMessage(body, actor, { maxBatch, batchConcurrency });
        if (res !== null) process.stdout.write(`${JSON.stringify(res)}\n`);
      } catch {
        process.stderr.write("mcpfs stdio: internal error\n");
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
    // Bad limits stop startup here, before the drive opens.
    const limits = serveLimitsFromEnv(process.env);
    const drive = createSelfHostedMcpfs();
    const handler = createMcpHttpHandler({ drive, auth, ...limits });
    // A rejection that escapes some other code path is logged, not fatal, so a bug
    // elsewhere cannot silently take the drive down.
    process.on("unhandledRejection", () => {
      console.error("mcpfs serve: unhandled rejection");
    });
    const server = createServer((req, res) => void handler(req, res));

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
      console.error("Unknown command");
      usage();
      process.exit(1);
  }
}

main().catch((err) => {
  // Keep diagnostic categories, never an arbitrary remote response, argument or stack.
  const message = err instanceof Error ? err.message : "";
  const status = /^MCPFS HTTP ([1-5][0-9]{2})\b/.exec(message);
  if (message.startsWith("invalid API key config:")) {
    console.error("Invalid MCPFS_API_KEYS or MCPFS_API_KEY configuration.");
  } else if (message.startsWith("refusing to listen on ")) {
    console.error(process.env.MCPFS_HOST === "0.0.0.0"
      ? "refusing to listen on 0.0.0.0 without an API key"
      : "refusing to listen on a non-loopback host without an API key");
  } else if (status) {
    console.error("MCPFS HTTP", Number(status[1]));
  } else {
    const code = ["EACCES", "EAGAIN", "ENOENT", "EEXIST", "ENOTDIR", "EINVAL", "EISDIR", "EIO"]
      .find((value) => message.startsWith(value + ":"));
    console.error(code ?? "MCPFS command failed. Check the command, permissions and server configuration.");
  }
  process.exit(1);
});

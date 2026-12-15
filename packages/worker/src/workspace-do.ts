import { DurableObject } from "cloudflare:workers";
import { actorFromForwarded } from "./gateway.ts";
import {
  AgentMemory,
  D1SearchIndexAdapter,
  DurableObjectSqlAdapter,
  envNum,
  parseBlobScope,
  handleMcpMessage,
  jsonRpcParseError,
  LinuxVfsEngine,
  PosixError,
  R2BlobStore,
  type ActorContext,
  type D1DatabaseLike,
  type DoStorageLike,
  type MemoryTier,
  type R2BucketLike,
  type WatchEvent,
} from "@mcpfs/core";

export interface WorkerEnv {
  MCPFS_WORKSPACES: DurableObjectNamespace<McpfsWorkspace>;
  MCPFS_R2: R2Bucket;
  /** Optional Cloudflare D1 database for L2 global FTS5 BM25 search across workspaces. */
  MCPFS_D1?: D1Database;
  /** One key with every scope (named "default"). */
  MCPFS_API_KEY?: string;
  /** Named keys with scopes, limits and tenant; see parseApiKeys in @mcpfs/core. */
  MCPFS_API_KEYS?: string;
  /** "1" allows running without keys, for local `wrangler dev` only. */
  MCPFS_INSECURE_NO_AUTH?: string;
  /** Comma-separated CORS origins; unset or "*" allows any origin. */
  MCPFS_CORS_ORIGINS?: string;
  DEFAULT_TENANT?: string;
  DEFAULT_BRANCH?: string;
  BLOB_KEY_PREFIX?: string;
  /** "workspace" (default) or "tenant"; see McpfsConfig.blobScope. */
  BLOB_SCOPE?: string;
  /** Most forks in one ancestry line; see McpfsConfig.maxForkDepth. */
  MAX_FORK_DEPTH?: string;
  INLINE_THRESHOLD_BYTES?: string;
  CDC_MIN_BYTES?: string;
  CDC_AVG_BYTES?: string;
  CDC_MAX_BYTES?: string;
  HOT_CACHE_BYTES?: string;
  SEARCH_CONCURRENCY?: string;
  MEMORY_ROOT_DIR?: string;
}

/**
 * Durable Object hosting a single sharded LinuxVfsEngine workspace.
 * Zero hardcoded limits: all thresholds, CDC params, default branch, and memory paths come from Worker env.
 */
export class McpfsWorkspace extends DurableObject<WorkerEnv> {
  private vfs: LinuxVfsEngine | null = null;

  private engine(workspaceId: string, tenantId: string): LinuxVfsEngine {
    if (!this.vfs) {
      const sql = new DurableObjectSqlAdapter(this.ctx.storage as unknown as DoStorageLike);
      const blobs = new R2BlobStore(this.env.MCPFS_R2 as unknown as R2BucketLike);
      const searchIndex = this.env.MCPFS_D1
        ? new D1SearchIndexAdapter(this.env.MCPFS_D1 as unknown as D1DatabaseLike)
        : null;
      this.vfs = new LinuxVfsEngine({
        workspaceId,
        tenantId,
        sql,
        blobs,
        searchIndex,
        config: {
          defaultBranch: this.env.DEFAULT_BRANCH || "main",
          tenantId,
          blobKeyPrefix: this.env.BLOB_KEY_PREFIX || "tenants",
          blobScope: parseBlobScope(this.env.BLOB_SCOPE),
          maxForkDepth: envNum(this.env.MAX_FORK_DEPTH, 256),
          inlineThresholdBytes: envNum(this.env.INLINE_THRESHOLD_BYTES, 16 * 1024),
          cdcMinSize: envNum(this.env.CDC_MIN_BYTES, 32 * 1024),
          cdcAvgSize: envNum(this.env.CDC_AVG_BYTES, 64 * 1024),
          cdcMaxSize: envNum(this.env.CDC_MAX_BYTES, 256 * 1024),
          hotCacheMaxBytes: envNum(this.env.HOT_CACHE_BYTES, 8 * 1024 * 1024),
          maxSearchConcurrency: envNum(this.env.SEARCH_CONCURRENCY, 8),
          memory: this.env.MEMORY_ROOT_DIR ? { rootDir: this.env.MEMORY_ROOT_DIR } : undefined,
        },
        onWatch: (ev) => {
          this.broadcastWatch(ev);
          // Search index updates after a rename, copy, fork or restore finish after the response.
          if (this.vfs) this.ctx.waitUntil(this.vfs.flushSearchIndex());
        },
      });
    }
    return this.vfs;
  }

  private broadcastWatch(ev: WatchEvent): void {
    const payload = JSON.stringify(ev);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const attachment = ws.deserializeAttachment() as { branch?: string; prefix?: string } | null;
        if (attachment?.branch && attachment.branch !== "*" && attachment.branch !== ev.branch) continue;
        if (attachment?.prefix && !ev.path.startsWith(attachment.prefix)) continue;
        ws.send(payload);
      } catch {
        /* ignore closed socket */
      }
    }
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === "string" && message === "ping") {
      ws.send(JSON.stringify({ type: "pong", tsMs: Date.now() }));
    }
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const workspaceId = request.headers.get("x-mcpfs-workspace") ?? "default";
      const tenantId = request.headers.get("x-mcpfs-tenant") ?? this.env.DEFAULT_TENANT ?? "default";
      // Set by the Worker after it checked the API key (gateway.ts); callers can't reach the DO directly.
      const actor = actorFromForwarded(request);
      const vfs = this.engine(workspaceId, tenantId);

      // 1. Live WebSocket watch (inotify)
      if (url.pathname.endsWith("/watch") && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
        server.serializeAttachment({
          branch: url.searchParams.get("branch") ?? "*",
          prefix: url.searchParams.get("prefix") ?? "",
        });
        this.ctx.acceptWebSocket(server);
        return new Response(null, { status: 101, webSocket: client });
      }

      // 2. Streamable HTTP MCP endpoint (JSON-RPC 2.0)
      if (url.pathname.endsWith("/mcp")) {
        if (request.method !== "POST") {
          return jsonResp({ error: "POST JSON-RPC 2.0 required for /mcp" }, 405);
        }
        let body: unknown;
        try {
          body = await request.json();
        } catch (err) {
          return jsonResp(jsonRpcParseError(err instanceof Error ? err.message : undefined), 400);
        }
        // Malformed messages get a JSON-RPC error; only notifications get 202 with no body.
        const out = await handleMcpMessage(vfs, body, actor);
        if (out === null) return new Response(null, { status: 202 });
        return jsonResp(out, 200);
      }

      // 3. REST POSIX & Branching API
      return await this.handleRest(vfs, request, url, actor);
    } catch (err) {
      if (err instanceof PosixError) {
        return jsonResp(err.toJSON(), err.httpStatus);
      }
      return jsonResp({ error: err instanceof Error ? err.message : "Internal error" }, 500);
    }
  }

  private async handleRest(
    vfs: LinuxVfsEngine,
    req: Request,
    url: URL,
    actor: ActorContext,
  ): Promise<Response> {
    // Strip /v1/ws/:workspace prefix
    const sub = url.pathname.replace(/^\/v1\/ws\/[^/]+/, "") || "/";
    const branch = url.searchParams.get("branch") ?? vfs.config.defaultBranch;
    const pathParam = url.searchParams.get("path") ?? "/";

    // --- File content endpoints ---
    if (sub === "/fs/file") {
      if (req.method === "GET") {
        const offsetParam = url.searchParams.get("offset");
        const lenParam = url.searchParams.get("length");
        const st = vfs.stat(pathParam, { branch, actor });
        const bytes =
          offsetParam !== null || lenParam !== null
            ? await vfs.pread(pathParam, Number(offsetParam ?? 0), lenParam !== null ? Number(lenParam) : undefined, { branch, actor })
            : await vfs.readFile(pathParam, { branch, actor });
        const ab = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? (bytes.buffer as ArrayBuffer)
          : bytes.slice().buffer;
        return new Response(ab, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "x-mcpfs-ino": String(st.ino),
            "x-mcpfs-version": String(st.version),
            "x-mcpfs-storage": st.storage,
            "x-mcpfs-sha256": st.contentHash ?? "",
          },
        });
      }
      if (req.method === "PUT") {
        const bytes = new Uint8Array(await req.arrayBuffer());
        const expectedVersion = url.searchParams.has("expectedVersion")
          ? Number(url.searchParams.get("expectedVersion"))
          : undefined;
        const idempotencyKey = url.searchParams.get("idempotencyKey") ?? req.headers.get("idempotency-key") ?? undefined;
        const mode = url.searchParams.has("mode") ? Number(url.searchParams.get("mode")) : undefined;
        const createParents = url.searchParams.get("createParents") !== "false";
        const offsetParam = url.searchParams.get("offset");
        const st =
          offsetParam !== null
            ? await vfs.pwrite(pathParam, bytes, Number(offsetParam), { branch, expectedVersion, idempotencyKey, mode, createParents, actor })
            : await vfs.writeFile(pathParam, bytes, { branch, expectedVersion, idempotencyKey, mode, createParents, actor });
        return jsonResp(st, 200);
      }
      if (req.method === "POST") {
        const bytes = new Uint8Array(await req.arrayBuffer());
        const st = await vfs.appendFile(pathParam, bytes, { branch, createParents: true, actor });
        return jsonResp(st, 200);
      }
      if (req.method === "DELETE") {
        const recursive = url.searchParams.get("recursive") === "true";
        const force = url.searchParams.get("force") === "true";
        vfs.rm(pathParam, { branch, recursive, force, actor });
        return jsonResp({ ok: true, removed: pathParam }, 200);
      }
    }

    if (sub === "/fs/edit" && req.method === "POST") {
      const b = (await req.json()) as {
        path: string;
        oldString: string;
        newString: string;
        replaceAll?: boolean;
        expectedVersion?: number;
        branch?: string;
      };
      const out = await vfs.editFile(b.path, b.oldString, b.newString, {
        branch: b.branch ?? branch,
        replaceAll: b.replaceAll,
        expectedVersion: b.expectedVersion,
        actor,
      });
      return jsonResp(out, 200);
    }

    if (sub === "/fs/truncate" && req.method === "POST") {
      const b = (await req.json()) as { path: string; length?: number; branch?: string };
      return jsonResp(await vfs.truncate(b.path, b.length ?? 0, { branch: b.branch ?? branch, actor }), 200);
    }
    if (sub === "/fs/touch" && req.method === "POST") {
      const b = (await req.json()) as { path: string; branch?: string };
      return jsonResp(await vfs.touch(b.path, { branch: b.branch ?? branch, actor }), 200);
    }
    if (sub === "/fs/cat" && req.method === "GET") {
      return jsonResp(
        await vfs.cat(pathParam, {
          branch,
          startLine: url.searchParams.has("startLine") ? Number(url.searchParams.get("startLine")) : undefined,
          endLine: url.searchParams.has("endLine") ? Number(url.searchParams.get("endLine")) : undefined,
          numberLines: url.searchParams.get("numberLines") === "true",
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/head" && req.method === "GET") {
      return jsonResp(
        await vfs.head(pathParam, url.searchParams.has("lines") ? Number(url.searchParams.get("lines")) : 20, {
          branch,
          numberLines: url.searchParams.get("numberLines") === "true",
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/tail" && req.method === "GET") {
      return jsonResp(
        await vfs.tail(pathParam, url.searchParams.has("lines") ? Number(url.searchParams.get("lines")) : 20, {
          branch,
          numberLines: url.searchParams.get("numberLines") === "true",
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/wc" && req.method === "GET") {
      return jsonResp(await vfs.wc(pathParam, { branch, actor }), 200);
    }
    if (sub === "/fs/edit-lines" && req.method === "POST") {
      const b = (await req.json()) as { path: string; startLine: number; endLine: number; replacement: string; expectedVersion?: number; branch?: string };
      return jsonResp(
        await vfs.editLines(b.path, {
          branch: b.branch ?? branch,
          startLine: b.startLine,
          endLine: b.endLine,
          replacement: b.replacement,
          expectedVersion: b.expectedVersion,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/insert-lines" && req.method === "POST") {
      const b = (await req.json()) as { path: string; afterLine: number; content: string; expectedVersion?: number; branch?: string };
      return jsonResp(
        await vfs.insertLines(b.path, {
          branch: b.branch ?? branch,
          afterLine: b.afterLine,
          content: b.content,
          expectedVersion: b.expectedVersion,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/delete-lines" && req.method === "POST") {
      const b = (await req.json()) as { path: string; startLine: number; endLine: number; expectedVersion?: number; branch?: string };
      return jsonResp(
        await vfs.deleteLines(b.path, {
          branch: b.branch ?? branch,
          startLine: b.startLine,
          endLine: b.endLine,
          expectedVersion: b.expectedVersion,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/copy-lines" && req.method === "POST") {
      const b = (await req.json()) as {
        srcPath: string;
        dstPath: string;
        startLine: number;
        endLine: number;
        insertMode?: "overwrite" | "append" | "insert";
        insertAfterLine?: number;
        sourceBranch?: string;
        targetBranch?: string;
      };
      return jsonResp(
        await vfs.copyLines(b.srcPath, b.dstPath, {
          branch,
          startLine: b.startLine,
          endLine: b.endLine,
          insertMode: b.insertMode,
          insertAfterLine: b.insertAfterLine,
          sourceBranch: b.sourceBranch,
          targetBranch: b.targetBranch,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/replace-in-files" && req.method === "POST") {
      const b = (await req.json()) as {
        pattern: string;
        replacement: string;
        rootPath?: string;
        glob?: string;
        regex?: boolean;
        ignoreCase?: boolean;
        dryRun?: boolean;
        branch?: string;
      };
      return jsonResp(
        await vfs.replaceInFiles(b.pattern, b.replacement, {
          branch: b.branch ?? branch,
          rootPath: b.rootPath,
          glob: b.glob,
          regex: b.regex,
          ignoreCase: b.ignoreCase,
          dryRun: b.dryRun,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/batch-read" && req.method === "POST") {
      const b = (await req.json()) as { paths: string[]; branch?: string; concurrency?: number };
      return jsonResp({ results: await vfs.batchRead(b.paths ?? [], { branch: b.branch ?? branch, concurrency: b.concurrency, actor }) }, 200);
    }
    if (sub === "/fs/batch-write" && req.method === "POST") {
      const b = (await req.json()) as { files: { path: string; content: string; mode?: number }[]; branch?: string; concurrency?: number };
      return jsonResp({ results: await vfs.batchWrite(b.files ?? [], { branch: b.branch ?? branch, concurrency: b.concurrency, actor }) }, 200);
    }
    if (sub === "/fs/occurrences" && req.method === "GET") {
      return jsonResp(
        await vfs.searchOccurrences(url.searchParams.get("pattern") ?? "", {
          branch,
          path: url.searchParams.get("path") ?? undefined,
          glob: url.searchParams.get("glob") ?? undefined,
          regex: url.searchParams.get("regex") !== "false",
          ignoreCase: url.searchParams.get("ignoreCase") === "true",
          contextLines: url.searchParams.has("contextLines") ? Number(url.searchParams.get("contextLines")) : 2,
          maxMatches: url.searchParams.has("maxMatches") ? Number(url.searchParams.get("maxMatches")) : undefined,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/search" && req.method === "GET") {
      const extsParam = url.searchParams.get("extensions");
      const exclParam = url.searchParams.get("exclude");
      return jsonResp(
        await vfs.search(url.searchParams.get("q") ?? "", {
          branch,
          cwd: url.searchParams.get("cwd") ?? "/",
          pathPrefix: url.searchParams.get("pathPrefix") ?? undefined,
          mode: (url.searchParams.get("mode") as "quick" | "balanced" | "deep" | "adaptive" | null) ?? undefined,
          glob: url.searchParams.get("glob") ?? undefined,
          extensions: extsParam ? extsParam.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
          exclude: exclParam ? exclParam.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
          minSize: url.searchParams.has("minSize") ? Number(url.searchParams.get("minSize")) : undefined,
          maxSize: url.searchParams.has("maxSize") ? Number(url.searchParams.get("maxSize")) : undefined,
          limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
          deepScan: url.searchParams.get("deepScan") === "true",
          deadlineMs: url.searchParams.has("deadlineMs") ? Number(url.searchParams.get("deadlineMs")) : undefined,
          maxScanBytes: url.searchParams.has("maxScanBytes") ? Number(url.searchParams.get("maxScanBytes")) : undefined,
          maxStorageRequests: url.searchParams.has("maxStorageRequests")
            ? Number(url.searchParams.get("maxStorageRequests"))
            : undefined,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/prepend" && req.method === "POST") {
      const b = (await req.json()) as { path: string; content: string; expectedVersion?: number; idempotencyKey?: string; branch?: string };
      return jsonResp(
        await vfs.prepend(b.path, b.content, {
          branch: b.branch ?? branch,
          expectedVersion: b.expectedVersion,
          idempotencyKey: b.idempotencyKey,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/move-lines" && req.method === "POST") {
      const b = (await req.json()) as {
        srcPath: string;
        dstPath: string;
        startLine: number;
        endLine: number;
        insertMode?: "overwrite" | "append" | "insert";
        insertAfterLine?: number;
        idempotencyKey?: string;
        branch?: string;
      };
      return jsonResp(
        await vfs.moveLines(b.srcPath, b.dstPath, {
          branch: b.branch ?? branch,
          startLine: b.startLine,
          endLine: b.endLine,
          insertMode: b.insertMode,
          insertAfterLine: b.insertAfterLine,
          idempotencyKey: b.idempotencyKey,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/preview-patch" && req.method === "POST") {
      const b = (await req.json()) as { path: string; patch: string; branch?: string };
      return jsonResp(await vfs.previewPatch(b.path, b.patch, { branch: b.branch ?? branch, actor }), 200);
    }
    if (sub === "/fs/apply-patch" && req.method === "POST") {
      const b = (await req.json()) as { path: string; patch: string; expectedVersion?: number; idempotencyKey?: string; branch?: string };
      return jsonResp(
        await vfs.applyPatch(b.path, b.patch, {
          branch: b.branch ?? branch,
          expectedVersion: b.expectedVersion,
          idempotencyKey: b.idempotencyKey,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/checksum" && req.method === "GET") {
      const expected = url.searchParams.get("expected");
      return jsonResp(
        expected
          ? await vfs.verifyChecksum(pathParam, expected, { branch, actor })
          : await vfs.checksum(pathParam, { branch, actor }),
        200,
      );
    }
    if (sub === "/fs/versions" && req.method === "GET") {
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined;
      return jsonResp({ path: pathParam, branch, versions: vfs.listVersions(pathParam, { branch, limit, actor }) }, 200);
    }
    if (sub === "/fs/versions/restore" && req.method === "POST") {
      const b = (await req.json()) as { path: string; version: number; expectedVersion?: number; branch?: string };
      return jsonResp(
        await vfs.restoreVersion(b.path, b.version, {
          branch: b.branch ?? branch,
          expectedVersion: b.expectedVersion,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/trash" && req.method === "POST") {
      const b = (await req.json()) as { path: string; branch?: string };
      return jsonResp(vfs.trash(b.path, { branch: b.branch ?? branch, actor }), 200);
    }
    if (sub === "/fs/trash" && req.method === "GET") {
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined;
      return jsonResp({ entries: vfs.listTrash({ branch, limit, actor }) }, 200);
    }
    if (sub === "/fs/trash/restore" && req.method === "POST") {
      const b = (await req.json()) as { trashId: string; restorePath?: string };
      return jsonResp(vfs.restoreTrash(b.trashId, { restorePath: b.restorePath, actor }), 200);
    }
    if (sub === "/fs/xattr" && req.method === "GET") {
      const name = url.searchParams.get("name");
      return jsonResp(
        name
          ? { path: pathParam, name, value: vfs.getXattr(pathParam, name, { branch, actor }) }
          : { path: pathParam, attributes: vfs.listXattr(pathParam, { branch, actor }) },
        200,
      );
    }
    if (sub === "/fs/xattr" && req.method === "POST") {
      const b = (await req.json()) as { path: string; name: string; value?: string; remove?: boolean; branch?: string };
      if (b.remove || b.value === undefined) {
        vfs.removeXattr(b.path, b.name, { branch: b.branch ?? branch, actor });
        return jsonResp({ ok: true, removed: b.name }, 200);
      }
      return jsonResp(vfs.setXattr(b.path, b.name, b.value, { branch: b.branch ?? branch, actor }), 200);
    }
    if (sub === "/fs/diff-files" && req.method === "GET") {
      return jsonResp(
        await vfs.diffFiles(url.searchParams.get("pathA") ?? "/", url.searchParams.get("pathB") ?? "/", {
          branchA: url.searchParams.get("branchA") ?? branch,
          branchB: url.searchParams.get("branchB") ?? branch,
          actor,
        }),
        200,
      );
    }
    if (sub === "/fs/du" && req.method === "GET") {
      const maxDepth = url.searchParams.has("maxDepth") ? Number(url.searchParams.get("maxDepth")) : 2;
      return jsonResp({ entries: vfs.du(pathParam, { branch, maxDepth, actor }) }, 200);
    }

    // --- Agent Long-Term Memory (Linux FS Brain) ---
    if (sub === "/memory/remember" && req.method === "POST") {
      const mem = new AgentMemory(vfs);
      const b = (await req.json()) as { tier: MemoryTier; key: string; content: string; tags?: string[]; source?: string; confidence?: number; branch?: string };
      return jsonResp(await mem.remember({ ...b, branch: b.branch ?? branch, actor }), 201);
    }
    if (sub === "/memory/recall" && req.method === "GET") {
      const mem = new AgentMemory(vfs);
      return jsonResp(
        await mem.recall(url.searchParams.get("q") ?? "", {
          tier: (url.searchParams.get("tier") as MemoryTier | null) ?? undefined,
          branch,
          limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 8,
          deepScan: url.searchParams.get("deepScan") === "true",
          actor,
        }),
        200,
      );
    }
    if (sub === "/memory/session" && req.method === "POST") {
      const mem = new AgentMemory(vfs);
      const b = (await req.json()) as { sessionId: string; fromBranch?: string };
      return jsonResp(mem.startSession(b.sessionId, { fromBranch: b.fromBranch, actor }), 201);
    }
    if (sub === "/memory/consolidate" && req.method === "POST") {
      const mem = new AgentMemory(vfs);
      const b = (await req.json()) as { sessionBranch: string; targetBranch?: string; strategy?: "abort" | "ours" | "theirs" };
      return jsonResp(await mem.consolidateSession(b.sessionBranch, { targetBranch: b.targetBranch, strategy: b.strategy, actor }), 200);
    }

    // --- POSIX metadata & directory operations ---
    if (sub === "/fs/stat" && req.method === "GET") {
      const follow = url.searchParams.get("follow") !== "false";
      const st = follow ? vfs.stat(pathParam, { branch, actor }) : vfs.lstat(pathParam, { branch, actor });
      return jsonResp(st, 200);
    }
    if (sub === "/fs/readlink" && req.method === "GET") {
      return jsonResp({ target: vfs.readlink(pathParam, { branch, actor }) }, 200);
    }
    if (sub === "/fs/ls" && req.method === "GET") {
      return jsonResp({ path: pathParam, branch, entries: vfs.readdir(pathParam, { branch, actor }) }, 200);
    }
    if (sub === "/fs/mkdir" && req.method === "POST") {
      const b = (await req.json()) as { path: string; recursive?: boolean; mode?: number; branch?: string };
      return jsonResp(
        vfs.mkdir(b.path, { branch: b.branch ?? branch, recursive: b.recursive ?? true, mode: b.mode, actor }),
        201,
      );
    }
    if (sub === "/fs/rmdir" && req.method === "POST") {
      const b = (await req.json()) as { path: string; branch?: string };
      vfs.rmdir(b.path, { branch: b.branch ?? branch, actor });
      return jsonResp({ ok: true }, 200);
    }
    if (sub === "/fs/rename" && req.method === "POST") {
      const b = (await req.json()) as { from: string; to: string; branch?: string };
      vfs.rename(b.from, b.to, { branch: b.branch ?? branch, actor });
      return jsonResp({ ok: true, from: b.from, to: b.to }, 200);
    }
    if (sub === "/fs/copy" && req.method === "POST") {
      const b = (await req.json()) as { from: string; to: string; createParents?: boolean; branch?: string };
      return jsonResp(
        vfs.copyFile(b.from, b.to, { branch: b.branch ?? branch, createParents: b.createParents ?? true, actor }),
        200,
      );
    }
    if (sub === "/fs/link" && req.method === "POST") {
      const b = (await req.json()) as { target: string; path: string; symbolic?: boolean; branch?: string };
      const st =
        b.symbolic === false
          ? vfs.link(b.target, b.path, { branch: b.branch ?? branch, actor })
          : vfs.symlink(b.target, b.path, { branch: b.branch ?? branch, actor });
      return jsonResp(st, 201);
    }
    if (sub === "/fs/chmod" && req.method === "POST") {
      const b = (await req.json()) as { path: string; mode: number; branch?: string };
      return jsonResp(vfs.chmod(b.path, b.mode, { branch: b.branch ?? branch, actor }), 200);
    }
    if (sub === "/fs/chown" && req.method === "POST") {
      const b = (await req.json()) as { path: string; uid: number; gid: number; branch?: string };
      return jsonResp(vfs.chown(b.path, b.uid, b.gid, { branch: b.branch ?? branch, actor }), 200);
    }

    // --- Search & inspection ---
    if (sub === "/fs/find" && req.method === "GET") {
      const entries = vfs.find(pathParam, {
        branch,
        pattern: url.searchParams.get("pattern") ?? undefined,
        type: (url.searchParams.get("type") as "file" | "dir" | "symlink" | null) ?? undefined,
        maxDepth: url.searchParams.has("maxDepth") ? Number(url.searchParams.get("maxDepth")) : undefined,
        actor,
      });
      return jsonResp({ entries }, 200);
    }
    if (sub === "/fs/grep" && req.method === "GET") {
      const pattern = url.searchParams.get("pattern") ?? "";
      const matches = await vfs.grep(pattern, {
        branch,
        rootPath: pathParam,
        glob: url.searchParams.get("glob") ?? undefined,
        ignoreCase: url.searchParams.get("ignoreCase") === "true",
        maxMatches: url.searchParams.has("maxMatches") ? Number(url.searchParams.get("maxMatches")) : undefined,
        actor,
      });
      return jsonResp({ matches }, 200);
    }
    if (sub === "/fs/tree" && req.method === "GET") {
      const maxDepth = url.searchParams.has("maxDepth") ? Number(url.searchParams.get("maxDepth")) : undefined;
      return jsonResp({ tree: vfs.tree(pathParam, { branch, maxDepth, actor }) }, 200);
    }

    // --- O(1) Branching, Snapshots, Diff & 3-Way Merge ---
    if (sub === "/branches" && req.method === "GET") {
      return jsonResp({ branches: vfs.listBranches() }, 200);
    }
    if (sub === "/branches/fork" && req.method === "POST") {
      const b = (await req.json()) as { sourceBranch?: string; newBranch: string };
      return jsonResp(vfs.fork(b.sourceBranch ?? "main", b.newBranch, { actor }), 201);
    }
    if (sub === "/branches/merge" && req.method === "POST") {
      const b = (await req.json()) as { sourceBranch: string; targetBranch: string; strategy?: "abort" | "ours" | "theirs" };
      const res = await vfs.merge(b.sourceBranch, b.targetBranch, { strategy: b.strategy, actor });
      return jsonResp(res, res.ok ? 200 : 409);
    }
    if (sub.startsWith("/branches/") && req.method === "DELETE") {
      const name = decodeURIComponent(sub.slice("/branches/".length));
      vfs.deleteBranch(name, { actor });
      return jsonResp({ ok: true, deleted: name }, 200);
    }
    if (sub === "/snapshots" && req.method === "GET") {
      return jsonResp({ snapshots: vfs.listSnapshots() }, 200);
    }
    if (sub === "/snapshots" && req.method === "POST") {
      const b = (await req.json()) as { name: string; branch?: string; message?: string };
      return jsonResp(vfs.snapshot(b.name, { branch: b.branch ?? branch, message: b.message, actor }), 201);
    }
    if (sub === "/snapshots/restore" && req.method === "POST") {
      const b = (await req.json()) as { name: string };
      return jsonResp(vfs.restore(b.name, { actor }), 200);
    }
    if (sub === "/diff" && req.method === "GET") {
      const from = url.searchParams.get("from") ?? "main";
      const to = url.searchParams.get("to") ?? "main";
      return jsonResp({ from, to, changes: vfs.diff(from, to) }, 200);
    }

    // --- Advisory Locks, Audit, Stats & GC ---
    if (sub === "/locks" && req.method === "POST") {
      const b = (await req.json()) as { path: string; mode: "shared" | "exclusive"; ttlMs?: number; branch?: string };
      return jsonResp(vfs.flock(b.path, b.mode, { branch: b.branch ?? branch, ttlMs: b.ttlMs, actor }), 200);
    }
    if (sub === "/locks" && req.method === "DELETE") {
      vfs.funlock(pathParam, { branch, actor });
      return jsonResp({ ok: true }, 200);
    }
    if (sub === "/statfs" && req.method === "GET") {
      return jsonResp(vfs.statfs(branch), 200);
    }
    if (sub === "/audit" && req.method === "GET") {
      return jsonResp({
        events: vfs.auditLog({
          limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 50,
          agent: url.searchParams.get("agent") ?? undefined,
          branch: url.searchParams.get("branch") ?? undefined,
        }),
      }, 200);
    }
    if (sub === "/gc" && req.method === "POST") {
      const b = (await req.json().catch(() => ({}))) as { gracePeriodMs?: number };
      return jsonResp(await vfs.gc({ gracePeriodMs: b.gracePeriodMs, actor }), 200);
    }

    return jsonResp({ error: `Not found: ${req.method} ${sub}` }, 404);
  }
}

function jsonResp(data: unknown, status: number): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

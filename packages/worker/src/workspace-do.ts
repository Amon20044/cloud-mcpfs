import { DurableObject } from "cloudflare:workers";
import { actorFromForwarded } from "./gateway.ts";
import {
  D1SearchIndexAdapter,
  DurableObjectSqlAdapter,
  configFromEnv,
  handleMcpMessage,
  jsonRpcParseError,
  LinuxVfsEngine,
  PosixError,
  R2BlobStore,
  type D1DatabaseLike,
  type DoStorageLike,
  type R2BucketLike,
  type WatchEvent,
} from "@cloud-mcpfs/core";

export interface WorkerEnv {
  MCPFS_WORKSPACES: DurableObjectNamespace<McpfsWorkspace>;
  MCPFS_R2: R2Bucket;
  /** Optional Cloudflare D1 database for L2 global FTS5 BM25 search across workspaces. */
  MCPFS_D1?: D1Database;
  /** One key with every scope (named "default"). */
  MCPFS_API_KEY?: string;
  /** Named keys with scopes, limits and tenant; see parseApiKeys in @cloud-mcpfs/core. */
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
  MAX_SYMLINK_DEPTH?: string;
  LOCK_TTL_MS?: string;
  MAX_LOCK_TTL_MS?: string;
  GC_GRACE_MS?: string;
  MAX_INDEX_BYTES?: string;
  // Every config variable is read by configFromEnv in @cloud-mcpfs/core (see MCPFS_ENV_VARS).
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
        config: { ...configFromEnv(this.env as unknown as Record<string, unknown>), tenantId },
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

      // MCP is the one API: every file, branch and memory operation is a tool on /mcp.
      return jsonResp({ error: `Not found: ${url.pathname}. Use POST /mcp or the /watch WebSocket`, code: "ENOENT" }, 404);
    } catch (err) {
      if (err instanceof PosixError) {
        return jsonResp(err.toJSON(), err.httpStatus);
      }
      return jsonResp({ error: err instanceof Error ? err.message : "Internal error" }, 500);
    }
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

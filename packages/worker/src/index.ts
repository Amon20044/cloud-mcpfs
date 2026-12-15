import { encodeKeySegment } from "@cloud-mcpfs/core";
import { corsOrigin, forwardHeaders, identify } from "./gateway.ts";
import { McpfsWorkspace, type WorkerEnv } from "./workspace-do.ts";

export { McpfsWorkspace };

const CORS_BASE = {
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, x-api-key, x-mcpfs-agent, x-mcpfs-tenant",
};

function withCors(res: Response, origin: string | null): Response {
  if (res.status === 101) return res; // WebSocket upgrade
  const h = new Headers(res.headers);
  if (origin) {
    for (const [k, v] of Object.entries(CORS_BASE)) h.set(k, v);
    h.set("access-control-allow-origin", origin);
    if (origin !== "*") h.append("vary", "Origin");
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

function blobResponse(body: ReadableStream, hash: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      // Content-addressed, so it never changes, but it was served to an authenticated
      // caller: browsers may keep it, shared caches must not hand it to anyone else.
      "cache-control": "private, max-age=31536000, immutable",
      etag: `"${hash}"`,
    },
  });
}

/**
 * Cloud MCPFS Worker API Gateway:
 *  - GET  /health                         -> health & runtime info
 *  - POST /mcp?workspace=<ws>             -> Streamable HTTP MCP JSON-RPC 2.0
 *  - GET  /v1/blobs/:hash                 -> Direct immutable R2 blob read, tenant-wide key (bypasses DO!)
 *  - GET  /v1/ws/:workspace/blobs/:hash   -> Same, workspace-scoped key first, then the tenant-wide key
 *  - GET  /v1/ws/:workspace/watch         -> WebSocket change feed from the workspace's Durable Object
 *
 * Every file, branch and memory operation is an MCP tool on /mcp; there is no separate REST API.
 *
 * Every route but /health needs an API key (MCPFS_API_KEYS / MCPFS_API_KEY). The key decides
 * the caller's name, scopes, path and branch limits and tenant; see gateway.ts.
 */
export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const origin = corsOrigin(request, env);
    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), origin);
    }

    const url = new URL(request.url);

    if (url.pathname === "/health" || url.pathname === "/") {
      return withCors(
        Response.json({
          service: "cloud-mcpfs",
          version: "1.0.0",
          status: "ok",
          engine: "Linux VFS + SQLite Durable Objects + FastCDC R2 CAS",
          protocols: ["mcp-2025-03-26", "websocket-inotify"],
        }),
        origin,
      );
    }

    let decision: Awaited<ReturnType<typeof identify>>;
    try {
      decision = await identify(request, env);
    } catch (err) {
      // A broken key config fails closed.
      const message = err instanceof Error ? err.message : String(err);
      return withCors(Response.json({ error: message, code: "EIO" }, { status: 500 }), origin);
    }
    if (!decision.ok) {
      const headers = decision.status === 401 ? { "www-authenticate": "Bearer" } : undefined;
      return withCors(Response.json({ error: decision.error, code: decision.code }, { status: decision.status, headers }), origin);
    }
    const { identity } = decision;
    const tenant = identity.tenant;

    // Direct immutable R2 blob streaming (bypasses the DO completely)
    const blobMatch = url.pathname.match(/^\/v1\/blobs\/([a-f0-9]{64})$/);
    if (blobMatch && request.method === "GET") {
      const hash = blobMatch[1]!;
      const prefix = env.BLOB_KEY_PREFIX || "tenants";
      const key = `${prefix}/${tenant}/blobs/${hash}`;
      const obj = await env.MCPFS_R2.get(key);
      if (!obj) return withCors(Response.json({ error: "ENOENT: blob not found", code: "ENOENT" }, { status: 404 }), origin);
      return withCors(blobResponse(obj.body, hash), origin);
    }

    // Workspace-scoped chunk read: the workspace's own key first, then the tenant-wide
    // key that older data (and BLOB_SCOPE=tenant deployments) use.
    const wsBlobMatch = url.pathname.match(/^\/v1\/ws\/([^/]+)\/blobs\/([a-f0-9]{64})$/);
    if (wsBlobMatch && request.method === "GET") {
      const ws = decodeURIComponent(wsBlobMatch[1]!);
      const hash = wsBlobMatch[2]!;
      const prefix = env.BLOB_KEY_PREFIX || "tenants";
      const keys = [
        `${prefix}/${encodeKeySegment(tenant)}/ws/${encodeKeySegment(ws)}/blobs/${hash}`,
        `${prefix}/${tenant}/blobs/${hash}`,
      ];
      for (const key of keys) {
        const obj = await env.MCPFS_R2.get(key);
        if (obj) return withCors(blobResponse(obj.body, hash), origin);
      }
      return withCors(Response.json({ error: "ENOENT: blob not found", code: "ENOENT" }, { status: 404 }), origin);
    }

    // Route /mcp?workspace=<id> and the /v1/ws/:workspace/watch WebSocket -> sharded Durable Object
    let workspaceId = "default";
    const watchMatch = url.pathname.match(/^\/v1\/ws\/([^/]+)\/watch$/);
    if (watchMatch) {
      workspaceId = decodeURIComponent(watchMatch[1]!);
    } else if (url.pathname === "/mcp") {
      workspaceId = url.searchParams.get("workspace") ?? "default";
    } else {
      return withCors(Response.json({ error: `Route not found: ${url.pathname}` }, { status: 404 }), origin);
    }

    // Tenant ids never contain ':' (gateway.ts checks), so this key is unambiguous.
    const doKey = `${tenant}:${workspaceId}`;
    const stub = env.MCPFS_WORKSPACES.get(env.MCPFS_WORKSPACES.idFromName(doKey));
    const forwarded = new Request(request.url, {
      method: request.method,
      headers: forwardHeaders(request, identity, workspaceId),
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    });

    const resp = await stub.fetch(forwarded);
    return withCors(resp, origin);
  },
};

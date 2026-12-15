import { encodeKeySegment } from "@mcpfs/core";
import { McpfsWorkspace, type WorkerEnv } from "./workspace-do.ts";

export { McpfsWorkspace };

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, x-api-key, x-mcpfs-agent, x-mcpfs-tenant, x-mcpfs-scopes, x-mcpfs-prefixes, x-mcpfs-branches",
};

function isAuthorized(req: Request, env: WorkerEnv): boolean {
  if (!env.MCPFS_API_KEY) return true;
  const auth = req.headers.get("authorization");
  const bearer = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : null;
  const xKey = req.headers.get("x-api-key")?.trim() ?? null;
  const qKey = new URL(req.url).searchParams.get("key")?.trim() ?? null;
  const candidate = bearer ?? xKey ?? qKey;
  return Boolean(candidate && timingSafeEqual(candidate, env.MCPFS_API_KEY));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function withCors(res: Response): Response {
  if (res.status === 101) return res; // WebSocket upgrade
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) h.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

function blobResponse(body: ReadableStream, hash: string): Response {
  return withCors(
    new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "cache-control": "public, max-age=31536000, immutable",
        etag: `"${hash}"`,
      },
    }),
  );
}

/**
 * Cloud MCPFS Worker API Gateway:
 *  - GET  /health                         -> health & runtime info
 *  - POST /mcp?workspace=<ws>             -> Streamable HTTP MCP JSON-RPC 2.0
 *  - GET  /v1/blobs/:hash                 -> Direct edge-cached immutable R2 blob read, tenant-wide key (bypasses DO!)
 *  - GET  /v1/ws/:workspace/blobs/:hash   -> Same, workspace-scoped key first, then the tenant-wide key
 *  - ALL  /v1/ws/:workspace/*             -> Routed to sharded McpfsWorkspace Durable Object
 */
export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (url.pathname === "/health" || url.pathname === "/") {
      return withCors(
        Response.json({
          service: "cloud-mcpfs",
          version: "1.0.0",
          status: "ok",
          engine: "Linux VFS + SQLite Durable Objects + FastCDC R2 CAS",
          protocols: ["mcp-2025-03-26", "rest-v1", "websocket-inotify"],
        }),
      );
    }

    if (!isAuthorized(request, env)) {
      return withCors(Response.json({ error: "Unauthorized", code: "EACCES" }, { status: 401 }));
    }

    const tenant = request.headers.get("x-mcpfs-tenant") ?? env.DEFAULT_TENANT ?? "default";

    // Direct immutable R2 blob streaming (bypasses DO completely, cached at edge forever)
    const blobMatch = url.pathname.match(/^\/v1\/blobs\/([a-f0-9]{64})$/);
    if (blobMatch && request.method === "GET") {
      const hash = blobMatch[1]!;
      const prefix = env.BLOB_KEY_PREFIX || "tenants";
      const key = `${prefix}/${tenant}/blobs/${hash}`;
      const obj = await env.MCPFS_R2.get(key);
      if (!obj) return withCors(Response.json({ error: "ENOENT: blob not found", code: "ENOENT" }, { status: 404 }));
      return blobResponse(obj.body, hash);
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
        if (obj) return blobResponse(obj.body, hash);
      }
      return withCors(Response.json({ error: "ENOENT: blob not found", code: "ENOENT" }, { status: 404 }));
    }

    // Route /mcp?workspace=<id> or /v1/ws/:workspace/* -> sharded Durable Object
    let workspaceId = "default";
    const wsMatch = url.pathname.match(/^\/v1\/ws\/([^/]+)/);
    if (wsMatch) {
      workspaceId = decodeURIComponent(wsMatch[1]!);
    } else if (url.pathname === "/mcp") {
      workspaceId = url.searchParams.get("workspace") ?? "default";
    } else {
      return withCors(Response.json({ error: `Route not found: ${url.pathname}` }, { status: 404 }));
    }

    const doKey = `${tenant}:${workspaceId}`;
    const stub = env.MCPFS_WORKSPACES.get(env.MCPFS_WORKSPACES.idFromName(doKey));
    const fwdHeaders = new Headers(request.headers);
    fwdHeaders.set("x-mcpfs-workspace", workspaceId);
    fwdHeaders.set("x-mcpfs-tenant", tenant);

    const forwarded = new Request(request.url, {
      method: request.method,
      headers: fwdHeaders,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    });

    const resp = await stub.fetch(forwarded);
    return withCors(resp);
  },
};

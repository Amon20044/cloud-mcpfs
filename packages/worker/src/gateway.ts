import { ApiKeyAuthenticator, apiKeysFromEnv, type ActorContext } from "@cloud-mcpfs/core";

/**
 * Who is calling, decided once at the edge.
 *
 * The Worker authenticates the request, then forwards the result to the Durable Object
 * in one `x-mcpfs-actor` header after removing every `x-mcpfs-*` header the caller sent.
 * The Durable Object is only reachable through the Worker, so it can trust that header.
 * Scopes, prefixes, branches and tenant come from the key, never from the caller.
 */

export interface GatewayEnv {
  MCPFS_API_KEY?: string;
  MCPFS_API_KEYS?: string;
  DEFAULT_TENANT?: string;
  /** "1" lets the Worker run without keys (for `wrangler dev`); anyone can then act as admin. */
  MCPFS_INSECURE_NO_AUTH?: string;
  /** Comma-separated origins allowed by CORS; unset or "*" allows any origin. */
  MCPFS_CORS_ORIGINS?: string;
}

export const ACTOR_HEADER = "x-mcpfs-actor";
export const TENANT_HEADER = "x-mcpfs-tenant";
export const WORKSPACE_HEADER = "x-mcpfs-workspace";

export interface Identity {
  actor: ActorContext;
  tenant: string;
}

/** Tenant ids are one plain segment: they are part of Durable Object names and object keys. */
const TENANT_RE = /^[A-Za-z0-9._-]{1,64}$/;

export type GatewayDecision = { ok: true; identity: Identity } | { ok: false; status: number; error: string; code: string };

const cache = new WeakMap<object, { spec: string; auth: ApiKeyAuthenticator }>();

/** One authenticator per env object, rebuilt if the key config changes. Throws on a bad config. */
export function authenticatorFor(env: GatewayEnv): ApiKeyAuthenticator {
  const spec = `${env.MCPFS_API_KEYS ?? ""}\u0000${env.MCPFS_API_KEY ?? ""}`;
  const hit = cache.get(env);
  if (hit && hit.spec === spec) return hit.auth;
  const auth = new ApiKeyAuthenticator(apiKeysFromEnv({ MCPFS_API_KEYS: env.MCPFS_API_KEYS, MCPFS_API_KEY: env.MCPFS_API_KEY }));
  cache.set(env, { spec, auth });
  return auth;
}

function presentedKey(req: Request, url: URL): string | null {
  const auth = req.headers.get("authorization")?.trim() ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim();
  if (bearer) return bearer;
  const xKey = req.headers.get("x-api-key")?.trim();
  if (xKey) return xKey;
  // Browsers can't set headers on a WebSocket, so `?key=` is accepted for /watch upgrades
  // only. Everywhere else a key in the URL would end up in logs and browser history.
  const isWatchUpgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket" && url.pathname.endsWith("/watch");
  return isWatchUpgrade ? (url.searchParams.get("key")?.trim() ?? null) : null;
}

/** Authenticates a request and works out its tenant. */
export async function identify(req: Request, env: GatewayEnv): Promise<GatewayDecision> {
  const url = new URL(req.url);
  const defaultTenant = env.DEFAULT_TENANT || "default";
  const requestedTenant = req.headers.get(TENANT_HEADER)?.trim() || null;
  if (requestedTenant && !TENANT_RE.test(requestedTenant)) {
    return { ok: false, status: 400, code: "EINVAL", error: "tenant must be 1-64 letters, digits, '.', '_' or '-'" };
  }
  const label = req.headers.get("x-mcpfs-agent");
  const auth = authenticatorFor(env);

  if (auth.isOpen) {
    if (env.MCPFS_INSECURE_NO_AUTH !== "1") {
      return {
        ok: false,
        status: 503,
        code: "EACCES",
        error: "No API key is configured. Set MCPFS_API_KEYS or MCPFS_API_KEY (or MCPFS_INSECURE_NO_AUTH=1 for local development).",
      };
    }
    return {
      ok: true,
      identity: { actor: { agent: label?.trim() || "api-client", scopes: ["read", "write", "admin"] }, tenant: requestedTenant ?? defaultTenant },
    };
  }

  const hit = await auth.authenticateKey(presentedKey(req, url), label);
  if (!hit) return { ok: false, status: 401, code: "EACCES", error: "Unauthorized" };

  const keyTenant = hit.entry.tenant;
  let tenant: string;
  if (keyTenant === "*") tenant = requestedTenant ?? defaultTenant;
  else {
    tenant = keyTenant ?? defaultTenant;
    if (requestedTenant && requestedTenant !== tenant) {
      return { ok: false, status: 403, code: "EACCES", error: `key '${hit.entry.name}' is not allowed on tenant '${requestedTenant}'` };
    }
  }
  return { ok: true, identity: { actor: hit.actor, tenant } };
}

/** Headers for the Durable Object: the caller's own `x-mcpfs-*` headers removed, ours added. */
export function forwardHeaders(req: Request, identity: Identity, workspaceId: string): Headers {
  const h = new Headers();
  for (const [k, v] of req.headers) {
    const name = k.toLowerCase();
    if (name.startsWith("x-mcpfs-") || name === "authorization" || name === "x-api-key") continue;
    h.set(k, v);
  }
  h.set(ACTOR_HEADER, JSON.stringify(identity.actor));
  h.set(TENANT_HEADER, identity.tenant);
  h.set(WORKSPACE_HEADER, workspaceId);
  return h;
}

/** Reads the actor the Worker forwarded. A missing or broken header gets no access at all. */
export function actorFromForwarded(req: Request): ActorContext {
  const raw = req.headers.get(ACTOR_HEADER);
  if (raw) {
    try {
      const a = JSON.parse(raw) as ActorContext;
      if (a && typeof a.agent === "string" && Array.isArray(a.scopes)) return a;
    } catch {
      // fall through
    }
  }
  return { agent: "anonymous", scopes: [] };
}

/** The `access-control-allow-origin` value for this request, or null to send none. */
export function corsOrigin(req: Request, env: GatewayEnv): string | null {
  const list = (env.MCPFS_CORS_ORIGINS ?? "*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0 || list.includes("*")) return "*";
  const origin = req.headers.get("origin");
  return origin && list.includes(origin) ? origin : null;
}

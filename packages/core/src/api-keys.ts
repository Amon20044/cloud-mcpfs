import type { ActorContext } from "./posix.ts";

/**
 * API keys for the HTTP servers (`mcpfs serve` and the Worker).
 *
 * Each key has a name and its own scopes, so a server can hand out a read-only key
 * and the audit log and file locks always show which key acted. Keys are compared as
 * SHA-256 digests in constant time. Uses Web Crypto only, so it runs on Node and Workers.
 */

export type ApiScope = "read" | "write" | "admin";

export interface ApiKeyEntry {
  /** Shown as the actor in the audit log and as the holder of file locks. */
  name: string;
  /** The secret callers send as `Authorization: Bearer <key>`. */
  key: string;
  scopes: ApiScope[];
  /** Optional path prefixes this key may touch (see ActorContext.allowedPrefixes). */
  allowedPrefixes?: string[];
  /** Optional branches this key may touch (see ActorContext.allowedBranches). */
  allowedBranches?: string[];
  /**
   * Tenant this key belongs to (multi-tenant servers such as the Worker). Unset means the
   * server's default tenant; "*" lets the caller pick any tenant.
   */
  tenant?: string;
}

const SCOPES: readonly ApiScope[] = ["read", "write", "admin"];
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** Shortest secret accepted; anything shorter is guessable. */
export const MIN_API_KEY_LENGTH = 16;

function fail(msg: string): never {
  throw new RangeError(`invalid API key config: ${msg}`);
}

function checkEntry(e: ApiKeyEntry): ApiKeyEntry {
  if (!NAME_RE.test(e.name)) fail(`name '${e.name}' must be 1-64 letters, digits, '.', '_' or '-'`);
  if (typeof e.key !== "string" || e.key.length < MIN_API_KEY_LENGTH) {
    fail(`key '${e.name}' must be at least ${MIN_API_KEY_LENGTH} characters`);
  }
  if (!Array.isArray(e.scopes) || e.scopes.length === 0) fail(`key '${e.name}' needs at least one scope`);
  if (e.tenant !== undefined && (typeof e.tenant !== "string" || !e.tenant)) fail(`key '${e.name}' has an empty tenant`);
  for (const s of e.scopes) if (!SCOPES.includes(s)) fail(`key '${e.name}' has unknown scope '${s}'`);
  return {
    name: e.name,
    key: e.key,
    scopes: [...new Set(e.scopes)],
    ...(e.allowedPrefixes?.length ? { allowedPrefixes: [...e.allowedPrefixes] } : {}),
    ...(e.allowedBranches?.length ? { allowedBranches: [...e.allowedBranches] } : {}),
    ...(e.tenant !== undefined ? { tenant: e.tenant } : {}),
  };
}

/**
 * Parses `MCPFS_API_KEYS`. Two forms:
 * - compact: `name:scope+scope:key`, comma or newline separated,
 *   e.g. `ci:read+write:sk_live_x, viewer:read:sk_live_y`
 * - JSON: an array of ApiKeyEntry, for prefixes and branches.
 * Any mistake throws, so a typo never leaves a server open or a key ignored.
 */
export function parseApiKeys(spec: string): ApiKeyEntry[] {
  const text = spec.trim();
  if (!text) return [];
  let entries: ApiKeyEntry[];
  if (text.startsWith("[")) {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      fail("MCPFS_API_KEYS starts with '[' but is not valid JSON");
    }
    if (!Array.isArray(raw)) fail("JSON form must be an array");
    entries = (raw as ApiKeyEntry[]).map(checkEntry);
  } else {
    entries = text
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((part) => {
        const first = part.indexOf(":");
        const second = part.indexOf(":", first + 1);
        if (first < 0 || second < 0) fail(`'${part.slice(0, 24)}…' is not name:scopes:key`);
        return checkEntry({
          name: part.slice(0, first),
          scopes: part.slice(first + 1, second).split("+").map((s) => s.trim()) as ApiScope[],
          key: part.slice(second + 1),
        });
      });
  }
  const names = new Set<string>();
  const keys = new Set<string>();
  for (const e of entries) {
    if (names.has(e.name)) fail(`duplicate key name '${e.name}'`);
    if (keys.has(e.key)) fail(`key '${e.name}' reuses another key's secret`);
    names.add(e.name);
    keys.add(e.key);
  }
  return entries;
}

/**
 * Keys from the environment: `MCPFS_API_KEYS` (named, scoped) plus the older single
 * `MCPFS_API_KEY`, which becomes a key named "default" with every scope.
 */
export function apiKeysFromEnv(env: Record<string, string | undefined>): ApiKeyEntry[] {
  const entries = parseApiKeys(env.MCPFS_API_KEYS ?? "");
  const legacy = env.MCPFS_API_KEY?.trim();
  if (legacy) {
    const merged = [...entries, { name: "default", key: legacy, scopes: [...SCOPES] }];
    // Re-run the checks so a clash with MCPFS_API_KEYS is reported, not silently resolved.
    return parseApiKeys(JSON.stringify(merged));
  }
  return entries;
}

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Constant-time comparison of two equal-length digests. */
function sameDigest(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ (b[i] ?? 0);
  return diff === 0;
}

/** Agent labels from callers are kept short and printable; they only refine the key name. */
function cleanAgentLabel(label: string | null | undefined): string | null {
  if (!label) return null;
  const clean = label.replace(/[^A-Za-z0-9._@-]/g, "").slice(0, 64);
  return clean || null;
}

export class ApiKeyAuthenticator {
  private readonly entries: ApiKeyEntry[];
  private digests: Promise<Uint8Array[]> | null = null;

  constructor(entries: ApiKeyEntry[]) {
    this.entries = entries.map(checkEntry);
  }

  /** True when no key is configured (the server is open). */
  get isOpen(): boolean {
    return this.entries.length === 0;
  }

  /**
   * Returns the actor for a request, or null when the key is missing or wrong.
   * The actor is always named after the key, so a caller can't act as another key
   * (for example to get past that key's file lock). An `agentLabel` (the
   * `x-mcpfs-agent` header) is appended as `key/label` to tell agents apart.
   */
  async authenticate(authorization: string | null | undefined, agentLabel?: string | null): Promise<ActorContext | null> {
    const key = bearerToken(authorization);
    if (key === null) return null;
    return (await this.authenticateKey(key, agentLabel))?.actor ?? null;
  }

  /** Like `authenticate`, for a bare key; also returns the matched entry (for its tenant). */
  async authenticateKey(
    key: string | null | undefined,
    agentLabel?: string | null,
  ): Promise<{ entry: ApiKeyEntry; actor: ActorContext } | null> {
    if (this.isOpen || !key) return null;
    this.digests ??= Promise.all(this.entries.map((e) => sha256(e.key)));
    const [expected, got] = await Promise.all([this.digests, sha256(key)]);
    // Compare against every key, so the time taken doesn't depend on which one matched.
    let found: ApiKeyEntry | null = null;
    expected.forEach((d, i) => {
      if (sameDigest(d, got)) found = this.entries[i]!;
    });
    if (!found) return null;
    const entry: ApiKeyEntry = found;
    const label = cleanAgentLabel(agentLabel);
    const actor: ActorContext = {
      agent: label ? `${entry.name}/${label}` : entry.name,
      scopes: [...entry.scopes],
      ...(entry.allowedPrefixes ? { allowedPrefixes: [...entry.allowedPrefixes] } : {}),
      ...(entry.allowedBranches ? { allowedBranches: [...entry.allowedBranches] } : {}),
    };
    return { entry, actor };
  }
}

/** Loopback hosts, where a server without keys is reachable only from this machine. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

/**
 * Refuses to run a server without keys anywhere but loopback, unless the operator opts
 * in with `allowNoAuth` (MCPFS_INSECURE_NO_AUTH=1). Returns a warning to print, if any.
 */
export function checkServerAuth(opts: { host: string; auth: ApiKeyAuthenticator; allowNoAuth?: boolean }): string | null {
  if (!opts.auth.isOpen) return null;
  if (isLoopbackHost(opts.host)) {
    return `no API key set: anyone on this machine can read and write the drive. Set MCPFS_API_KEYS or MCPFS_API_KEY.`;
  }
  if (opts.allowNoAuth) {
    return `no API key set and listening on ${opts.host}: anyone who can reach this port has full access (MCPFS_INSECURE_NO_AUTH=1).`;
  }
  throw new Error(
    `refusing to listen on ${opts.host} without an API key. Set MCPFS_API_KEYS or MCPFS_API_KEY, ` +
      `listen on 127.0.0.1, or set MCPFS_INSECURE_NO_AUTH=1 to accept an open server.`,
  );
}

/**
 * The key in an `Authorization: Bearer <key>` header, or null. Parsed without a backtracking
 * regex, so a long run of spaces can't make it slow; a key with a line break is refused.
 */
export function bearerToken(header: string | null | undefined): string | null {
  const value = header?.trim() ?? "";
  if (value.length < 7 || value.slice(0, 6).toLowerCase() !== "bearer" || !/\s/.test(value[6]!)) return null;
  const key = value.slice(7).trim();
  if (key === "" || /[\r\n\u2028\u2029]/.test(key)) return null;
  return key;
}

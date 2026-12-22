import { stripTrailingSlashes } from "./path.ts";
import { CDC_AVG_SIZE, CDC_MAX_SIZE, CDC_MIN_SIZE } from "./cdc.ts";
import { INLINE_THRESHOLD_BYTES, SYMLOOP_MAX } from "./posix.ts";

/**
 * Zero-hardcoding runtime configuration for Cloud MCPFS.
 * Every storage boundary, CDC chunk parameter, branch default, cache budget,
 * concurrency limit, and memory layout path is caller-configurable.
 */
export interface MemoryLayoutConfig {
  rootDir: string;
  episodicDir: string;
  semanticDir: string;
  proceduralDir: string;
  workingDir: string;
  sessionBranchPrefix: string;
}

export interface McpfsConfig {
  defaultBranch: string;
  tenantId: string;
  blobKeyPrefix: string;
  /**
   * Who owns a stored chunk.
   * - "workspace" (default): chunks live under the workspace's own key prefix, so gc in
   *   one workspace can never delete a chunk another workspace uses. Dedup is per workspace.
   * - "tenant": chunks are shared by every workspace of a tenant (dedup across workspaces).
   *   A single workspace cannot know who else uses a shared chunk, so gc never deletes
   *   shared objects in this mode; it only unregisters them locally.
   */
  blobScope: BlobScope;
  /**
   * Most forks allowed in one ancestry line (main counts as 0). Every read walks the
   * line, so deeper chains read slower; a fork past the limit fails with EMLINK
   * instead of silently cutting the line short.
   */
  maxForkDepth: number;
  inlineThresholdBytes: number;
  cdcMinSize: number;
  cdcAvgSize: number;
  cdcMaxSize: number;
  hotCacheMaxBytes: number;
  maxSymlinkDepth: number;
  defaultLockTtlMs: number;
  maxLockTtlMs: number;
  defaultGcGraceMs: number;
  maxSearchConcurrency: number;
  maxIndexBytes: number;
  memory: MemoryLayoutConfig;
}

export type BlobScope = "workspace" | "tenant";

export type PartialMcpfsConfig = Partial<Omit<McpfsConfig, "memory">> & {
  memory?: Partial<MemoryLayoutConfig>;
};

export const DEFAULT_MEMORY_LAYOUT: MemoryLayoutConfig = {
  rootDir: "/memory",
  episodicDir: "/memory/episodic",
  semanticDir: "/memory/semantic",
  proceduralDir: "/memory/procedural",
  workingDir: "/memory/working",
  sessionBranchPrefix: "session/",
};

export const DEFAULT_MCPFS_CONFIG: McpfsConfig = {
  defaultBranch: "main",
  tenantId: "default",
  blobKeyPrefix: "tenants",
  blobScope: "workspace",
  maxForkDepth: 256,
  inlineThresholdBytes: INLINE_THRESHOLD_BYTES,
  cdcMinSize: CDC_MIN_SIZE,
  cdcAvgSize: CDC_AVG_SIZE,
  cdcMaxSize: CDC_MAX_SIZE,
  hotCacheMaxBytes: 8 * 1024 * 1024,
  maxSymlinkDepth: SYMLOOP_MAX,
  defaultLockTtlMs: 30_000,
  maxLockTtlMs: 300_000,
  defaultGcGraceMs: 60_000,
  maxSearchConcurrency: 8,
  maxIndexBytes: 256 * 1024,
  memory: DEFAULT_MEMORY_LAYOUT,
};

export function resolveMcpfsConfig(overrides?: PartialMcpfsConfig): McpfsConfig {
  const cdcMinSize = overrides?.cdcMinSize ?? DEFAULT_MCPFS_CONFIG.cdcMinSize;
  const cdcAvgSize = overrides?.cdcAvgSize ?? DEFAULT_MCPFS_CONFIG.cdcAvgSize;
  const cdcMaxSize = overrides?.cdcMaxSize ?? DEFAULT_MCPFS_CONFIG.cdcMaxSize;
  if (!(cdcMinSize >= 1 && cdcMinSize <= cdcAvgSize && cdcAvgSize <= cdcMaxSize)) {
    throw new RangeError(
      `chunk sizes must satisfy 1 <= cdcMinSize <= cdcAvgSize <= cdcMaxSize, got ${cdcMinSize}, ${cdcAvgSize}, ${cdcMaxSize}`,
    );
  }
  const rootDir = overrides?.memory?.rootDir ?? DEFAULT_MEMORY_LAYOUT.rootDir;
  const cleanRoot = stripTrailingSlashes(rootDir) || "/memory";
  return {
    defaultBranch: overrides?.defaultBranch ?? DEFAULT_MCPFS_CONFIG.defaultBranch,
    tenantId: overrides?.tenantId ?? DEFAULT_MCPFS_CONFIG.tenantId,
    blobKeyPrefix: overrides?.blobKeyPrefix ?? DEFAULT_MCPFS_CONFIG.blobKeyPrefix,
    blobScope: parseBlobScope(overrides?.blobScope),
    maxForkDepth: positiveInt("maxForkDepth", overrides?.maxForkDepth ?? DEFAULT_MCPFS_CONFIG.maxForkDepth),
    inlineThresholdBytes: overrides?.inlineThresholdBytes ?? DEFAULT_MCPFS_CONFIG.inlineThresholdBytes,
    cdcMinSize,
    cdcAvgSize,
    cdcMaxSize,
    hotCacheMaxBytes: overrides?.hotCacheMaxBytes ?? DEFAULT_MCPFS_CONFIG.hotCacheMaxBytes,
    maxSymlinkDepth: overrides?.maxSymlinkDepth ?? DEFAULT_MCPFS_CONFIG.maxSymlinkDepth,
    defaultLockTtlMs: overrides?.defaultLockTtlMs ?? DEFAULT_MCPFS_CONFIG.defaultLockTtlMs,
    maxLockTtlMs: overrides?.maxLockTtlMs ?? DEFAULT_MCPFS_CONFIG.maxLockTtlMs,
    defaultGcGraceMs: overrides?.defaultGcGraceMs ?? DEFAULT_MCPFS_CONFIG.defaultGcGraceMs,
    maxSearchConcurrency: Math.max(1, overrides?.maxSearchConcurrency ?? DEFAULT_MCPFS_CONFIG.maxSearchConcurrency),
    maxIndexBytes: overrides?.maxIndexBytes ?? DEFAULT_MCPFS_CONFIG.maxIndexBytes,
    memory: {
      rootDir: cleanRoot,
      episodicDir: overrides?.memory?.episodicDir ?? `${cleanRoot}/episodic`,
      semanticDir: overrides?.memory?.semanticDir ?? `${cleanRoot}/semantic`,
      proceduralDir: overrides?.memory?.proceduralDir ?? `${cleanRoot}/procedural`,
      workingDir: overrides?.memory?.workingDir ?? `${cleanRoot}/working`,
      sessionBranchPrefix: overrides?.memory?.sessionBranchPrefix ?? DEFAULT_MEMORY_LAYOUT.sessionBranchPrefix,
    },
  };
}

/**
 * Every environment variable that sets a config value, in one table. `configFromEnv` reads it,
 * and so the Worker, `createSelfHostedMcpfs` and `.env.example` agree on names and defaults:
 * a variable that is unset or empty leaves the default from `DEFAULT_MCPFS_CONFIG`.
 */
export const MCPFS_ENV_VARS = [
  { name: "MCPFS_BRANCH", key: "defaultBranch", kind: "string" },
  { name: "DEFAULT_BRANCH", key: "defaultBranch", kind: "string" },
  { name: "BLOB_KEY_PREFIX", key: "blobKeyPrefix", kind: "string" },
  { name: "BLOB_SCOPE", key: "blobScope", kind: "blobScope" },
  { name: "MAX_FORK_DEPTH", key: "maxForkDepth", kind: "count" },
  { name: "INLINE_THRESHOLD_BYTES", key: "inlineThresholdBytes", kind: "count" },
  { name: "CDC_MIN_BYTES", key: "cdcMinSize", kind: "count" },
  { name: "CDC_AVG_BYTES", key: "cdcAvgSize", kind: "count" },
  { name: "CDC_MAX_BYTES", key: "cdcMaxSize", kind: "count" },
  { name: "HOT_CACHE_BYTES", key: "hotCacheMaxBytes", kind: "count" },
  { name: "MAX_SYMLINK_DEPTH", key: "maxSymlinkDepth", kind: "count" },
  { name: "LOCK_TTL_MS", key: "defaultLockTtlMs", kind: "count" },
  { name: "MAX_LOCK_TTL_MS", key: "maxLockTtlMs", kind: "count" },
  { name: "GC_GRACE_MS", key: "defaultGcGraceMs", kind: "count" },
  { name: "SEARCH_CONCURRENCY", key: "maxSearchConcurrency", kind: "count" },
  { name: "MAX_INDEX_BYTES", key: "maxIndexBytes", kind: "count" },
  { name: "MEMORY_ROOT_DIR", key: "memory.rootDir", kind: "string" },
] as const;

/**
 * Config overrides from environment variables (see `MCPFS_ENV_VARS`), to pass to
 * `resolveMcpfsConfig` or an engine's `config`. Only variables that are set and non-empty
 * appear, so defaults live in one place. When two variables set the same value, the first in
 * the table wins (`MCPFS_BRANCH` over `DEFAULT_BRANCH`). Values that are not strings, such as
 * a Worker's bindings, are ignored.
 *
 * A number that is not a whole number of zero or more fails with a RangeError naming the
 * variable, instead of quietly running with the default.
 */
export function configFromEnv(env: Readonly<Record<string, unknown>>): PartialMcpfsConfig {
  const out: Record<string, unknown> = {};
  const memory: Record<string, string> = {};
  for (const v of MCPFS_ENV_VARS) {
    const raw = env[v.name];
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const text = raw.trim();
    let value: unknown;
    if (v.kind === "count") {
      if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
        throw new RangeError(`${v.name} must be a whole number of 0 or more, got '${raw}'`);
      }
      value = Number(text);
    } else if (v.kind === "blobScope") {
      value = parseBlobScope(text);
    } else {
      value = text;
    }
    if (v.key.startsWith("memory.")) {
      const k = v.key.slice("memory.".length);
      if (!(k in memory)) memory[k] = value as string;
    } else if (!(v.key in out)) {
      out[v.key] = value;
    }
  }
  if (Object.keys(memory).length > 0) out.memory = memory;
  return out as PartialMcpfsConfig;
}

/**
 * Parse optional numeric environment variable safely without hardcoding.
 * @deprecated Falls back to the default on a bad value without saying so. Use `configFromEnv`.
 */
export function envNum(val: string | undefined, fallback: number): number {
  if (!val) return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Accepts "workspace" or "tenant" (for example from a BLOB_SCOPE env var); anything else is rejected. */
export function parseBlobScope(val: string | undefined): BlobScope {
  if (val === undefined || val === "") return DEFAULT_MCPFS_CONFIG.blobScope;
  if (val === "workspace" || val === "tenant") return val;
  throw new RangeError(`blobScope must be "workspace" or "tenant", got '${val}'`);
}

function positiveInt(name: string, n: number): number {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`${name} must be a positive integer, got ${n}`);
  return n;
}

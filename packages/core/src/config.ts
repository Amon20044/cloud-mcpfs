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
  const rootDir = overrides?.memory?.rootDir ?? DEFAULT_MEMORY_LAYOUT.rootDir;
  const cleanRoot = rootDir.replace(/\/+$/, "") || "/memory";
  return {
    defaultBranch: overrides?.defaultBranch ?? DEFAULT_MCPFS_CONFIG.defaultBranch,
    tenantId: overrides?.tenantId ?? DEFAULT_MCPFS_CONFIG.tenantId,
    blobKeyPrefix: overrides?.blobKeyPrefix ?? DEFAULT_MCPFS_CONFIG.blobKeyPrefix,
    blobScope: parseBlobScope(overrides?.blobScope),
    maxForkDepth: positiveInt("maxForkDepth", overrides?.maxForkDepth ?? DEFAULT_MCPFS_CONFIG.maxForkDepth),
    inlineThresholdBytes: overrides?.inlineThresholdBytes ?? DEFAULT_MCPFS_CONFIG.inlineThresholdBytes,
    cdcMinSize: overrides?.cdcMinSize ?? DEFAULT_MCPFS_CONFIG.cdcMinSize,
    cdcAvgSize: overrides?.cdcAvgSize ?? DEFAULT_MCPFS_CONFIG.cdcAvgSize,
    cdcMaxSize: overrides?.cdcMaxSize ?? DEFAULT_MCPFS_CONFIG.cdcMaxSize,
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

/** Parse optional numeric environment variable safely without hardcoding. */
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

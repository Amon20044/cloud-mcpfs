import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgentMemory,
  configFromEnv,
  handleMcpMessage,
  handleMcpRequest,
  LinuxVfsEngine,
  LocalSqliteFtsAdapter,
  MemoryBlobStore,
  NodeSqliteAdapter,
  S3HttpBlobStore,
  SessionNavigator,
  type ActorContext,
  type BlobStore,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpMessageLimits,
  type PartialMcpfsConfig,
} from "@cloud-mcpfs/core";
import {
  toAnthropicTools,
  toLangChainTools,
  toOpenAITools,
  toVercelAITools,
  type ToolAdapterOptions,
} from "./adapters.ts";

/**
 * Zero-dependency persistent local-disk Content-Addressable BlobStore.
 * Used automatically when no R2/S3 credentials are configured in `.env`,
 * giving developers a 100% persistent local AI Agent Drive out of the box.
 */
export class LocalFileBlobStore implements BlobStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
    mkdirSync(this.rootDir, { recursive: true });
  }

  private filePath(key: string): string {
    const safe = key.replace(/^\/+/, "").replace(/\.\./g, "_");
    return join(this.rootDir, safe);
  }

  async get(key: string): Promise<Uint8Array | null> {
    const p = this.filePath(key);
    if (!existsSync(p)) return null;
    const buf = readFileSync(p);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async put(key: string, data: Uint8Array, opts?: { onlyIfAbsent?: boolean }): Promise<{ key: string; size: number; written: boolean }> {
    const p = this.filePath(key);
    if (opts?.onlyIfAbsent && existsSync(p)) {
      return { key, size: data.byteLength, written: false };
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
    return { key, size: data.byteLength, written: true };
  }

  async delete(key: string): Promise<void> {
    const p = this.filePath(key);
    if (existsSync(p)) unlinkSync(p);
  }

  async head(key: string): Promise<{ size: number } | null> {
    const p = this.filePath(key);
    if (!existsSync(p)) return null;
    const buf = readFileSync(p);
    return { size: buf.byteLength };
  }
}

export interface SelfHostedMcpfsOptions {
  /** Workspace identifier (default: `MCPFS_WORKSPACE` or `"default"`). */
  workspaceId?: string;
  /** Tenant namespace (default: `MCPFS_TENANT` or `"default"`). */
  tenantId?: string;
  /** Path to SQLite metadata & FTS5 DB file, or `":memory:"` (default: `MCPFS_SQLITE_PATH` or `"./.mcpfs/workspace.db"`). */
  sqlitePath?: string;
  /** Local CAS blob directory when R2/S3 is not configured (default: `MCPFS_BLOBS_DIR` or `"./.mcpfs/blobs"`). */
  blobsDir?: string;
  /** Optional explicit R2 / S3 configuration (auto-loaded from `R2_*` / `S3_*` env vars when omitted). */
  s3?: {
    endpoint: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    region?: string;
  };
  /** Set `false` to skip built-in SQLite FTS5 L2 index (default: `true`). */
  enableFts?: boolean;
  /** Optional custom BlobStore override. */
  blobs?: BlobStore;
  /** Zero-hardcoding VFS configuration overrides. */
  config?: PartialMcpfsConfig;
  /** Environment source (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
}

export interface SelfHostedMcpfs {
  readonly vfs: LinuxVfsEngine;
  readonly memory: AgentMemory;
  readonly blobBackend: "r2-s3" | "local-disk" | "memory" | "custom";
  readonly sqlitePath: string;
  createSession(opts?: { cwd?: string; branch?: string; actor?: ActorContext }): SessionNavigator;
  handleMcp(req: JsonRpcRequest, actor?: ActorContext): Promise<JsonRpcResponse>;
  /**
   * Handle a parsed JSON-RPC body as it came off the wire (request, notification or
   * batch). Answers malformed input with a JSON-RPC error instead of throwing; returns
   * null when nothing should be sent back.
   */
  handleMcpMessage(
    body: unknown,
    actor?: ActorContext,
    limits?: McpMessageLimits,
  ): Promise<JsonRpcResponse | JsonRpcResponse[] | null>;
  openAI(opts?: ToolAdapterOptions): ReturnType<typeof toOpenAITools>;
  anthropic(opts?: ToolAdapterOptions): ReturnType<typeof toAnthropicTools>;
  vercelAI(opts?: ToolAdapterOptions): ReturnType<typeof toVercelAITools>;
  langChain(opts?: ToolAdapterOptions): ReturnType<typeof toLangChainTools>;
  close(): void;
}

/**
 * Load a `.env` file into an env map without any external dependency (never overrides already-set env vars).
 */
export function loadDotEnv(filePath = ".env"): Record<string, string> {
  const loaded: Record<string, string> = {};
  if (!existsSync(filePath)) return loaded;
  const text = readFileSync(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    loaded[key] = val;
    if (process.env[key] === undefined) process.env[key] = val;
  }
  return loaded;
}

/**
 * One-line plug-in factory for self-hosted Cloud-MCPFS (zero hosted servers, zero Cloudflare Worker required).
 *
 * Uses built-in Node SQLite (`node:sqlite`) + SQLite FTS5 BM25 + your own R2 / S3 bucket
 * (or persistent local disk CAS when no R2/S3 env vars are set).
 */
/** `overrides` wins field by field, including inside `memory`. */
function mergeConfig(base: PartialMcpfsConfig, overrides: PartialMcpfsConfig | undefined): PartialMcpfsConfig {
  if (!overrides) return base;
  const memory = base.memory || overrides.memory ? { ...base.memory, ...overrides.memory } : undefined;
  return { ...base, ...overrides, ...(memory ? { memory } : {}) };
}

export function createSelfHostedMcpfs(opts: SelfHostedMcpfsOptions = {}): SelfHostedMcpfs {
  const env = opts.env ?? process.env;
  // An empty variable (`MCPFS_TENANT=` in .env) means unset, as in configFromEnv.
  const fromEnv = (name: string): string | undefined => env[name]?.trim() || undefined;
  const workspaceId = opts.workspaceId ?? fromEnv("MCPFS_WORKSPACE") ?? "default";
  const tenantId = opts.tenantId ?? fromEnv("MCPFS_TENANT") ?? "default";
  const sqlitePath = opts.sqlitePath ?? fromEnv("MCPFS_SQLITE_PATH") ?? "./.mcpfs/workspace.db";

  if (sqlitePath !== ":memory:") {
    mkdirSync(dirname(resolve(sqlitePath)), { recursive: true });
  }
  const db = new DatabaseSync(sqlitePath);
  const sql = new NodeSqliteAdapter(db);
  const searchIndex = opts.enableFts === false ? null : new LocalSqliteFtsAdapter(sql);

  const s3Endpoint = opts.s3?.endpoint ?? env.R2_S3_ENDPOINT ?? env.S3_ENDPOINT;
  const s3Bucket = opts.s3?.bucket ?? env.R2_BUCKET ?? env.S3_BUCKET;
  const s3AccessKey = opts.s3?.accessKeyId ?? env.R2_ACCESS_KEY_ID ?? env.S3_ACCESS_KEY_ID;
  const s3SecretKey = opts.s3?.secretAccessKey ?? env.R2_SECRET_ACCESS_KEY ?? env.S3_SECRET_ACCESS_KEY;
  const s3Region = opts.s3?.region ?? env.R2_REGION ?? env.S3_REGION ?? "auto";

  let blobs: BlobStore;
  let blobBackend: SelfHostedMcpfs["blobBackend"];

  if (opts.blobs) {
    blobs = opts.blobs;
    blobBackend = "custom";
  } else if (s3Endpoint && s3Bucket && s3AccessKey && s3SecretKey) {
    blobs = new S3HttpBlobStore({
      endpoint: s3Endpoint,
      bucket: s3Bucket,
      accessKeyId: s3AccessKey,
      secretAccessKey: s3SecretKey,
      region: s3Region,
    });
    blobBackend = "r2-s3";
  } else if (sqlitePath === ":memory:") {
    blobs = new MemoryBlobStore();
    blobBackend = "memory";
  } else {
    blobs = new LocalFileBlobStore(opts.blobsDir ?? fromEnv("MCPFS_BLOBS_DIR") ?? "./.mcpfs/blobs");
    blobBackend = "local-disk";
  }

  const vfs = new LinuxVfsEngine({
    workspaceId,
    tenantId,
    sql,
    blobs,
    searchIndex,
    config: mergeConfig({ ...configFromEnv(env), tenantId }, opts.config),
  });

  const memory = new AgentMemory(vfs);

  return {
    vfs,
    memory,
    blobBackend,
    sqlitePath,
    createSession: (sOpts) => new SessionNavigator(vfs, sOpts),
    handleMcp: (req, actor) => handleMcpRequest(vfs, req, actor),
    handleMcpMessage: (body, actor, limits) => handleMcpMessage(vfs, body, actor, limits),
    openAI: (aOpts) => toOpenAITools(vfs, aOpts),
    anthropic: (aOpts) => toAnthropicTools(vfs, aOpts),
    vercelAI: (aOpts) => toVercelAITools(vfs, aOpts),
    langChain: (aOpts) => toLangChainTools(vfs, aOpts),
    close: () => db.close(),
  };
}

export {
  DEFAULT_MCP_BATCH_CONCURRENCY,
  DEFAULT_MCP_MAX_BATCH,
  handleMcpMessage,
  handleMcpRequest,
  jsonRpcParseError,
  type McpMessageLimits,
} from "@cloud-mcpfs/core";

/** API key helpers for servers built on the self-hosted drive (used by `mcpfs serve`). */
export { ApiKeyAuthenticator, apiKeysFromEnv, checkServerAuth, parseApiKeys, type ApiKeyEntry } from "@cloud-mcpfs/core";

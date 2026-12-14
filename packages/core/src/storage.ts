import { sha256Hex, toHex } from "./cdc.ts";

/**
 * Runtime-agnostic SQLite and Object Storage adapters for Cloud MCPFS.
 * Allows the exact same LinuxVfsEngine to run on:
 *  - Cloudflare Durable Objects SQLite + R2Bucket (production edge)
 *  - Node.js built-in `node:sqlite` + S3/R2 HTTP SigV4 or MemoryBlobStore (local, CI, benchmarks)
 */

export type SqlParam = string | number | Uint8Array | null;

export interface SqlAdapter {
  exec(sql: string): void;
  all<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T[];
  first<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T | null;
  run(sql: string, ...params: SqlParam[]): { changes: number; lastInsertRowid?: number };
  transaction<T>(fn: () => T): T;
}

export interface BlobPutOptions {
  /** Conditional write: skip overwrite when object already exists (CAS idempotency). */
  onlyIfAbsent?: boolean;
  contentType?: string;
}

export interface BlobPutResult {
  key: string;
  size: number;
  written: boolean; // false when deduplicated/skipped by conditional write
}

export interface BlobStore {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, data: Uint8Array, opts?: BlobPutOptions): Promise<BlobPutResult>;
  head(key: string): Promise<{ size: number } | null>;
  delete(key: string): Promise<void>;
  list?(prefix: string): Promise<{ key: string; size: number }[]>;
}

/* ==================== 1. Node.js Built-in SQLite Adapter (Node 22+/24) ==================== */

export interface NodeDatabaseSyncLike {
  close?(): void;
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid?: number | bigint };
  };
}

export interface NodeSqliteAdapterOptions {
  /** Maximum retained prepared statements; 0 disables caching. */
  maxCachedStatements?: number;
}

export class NodeSqliteAdapter implements SqlAdapter {
  private readonly db: NodeDatabaseSyncLike;
  private txDepth = 0;
  private readonly statements = new Map<string, ReturnType<NodeDatabaseSyncLike["prepare"]>>();
  private readonly maxCachedStatements: number;
  private closed = false;

  constructor(db: NodeDatabaseSyncLike, options: NodeSqliteAdapterOptions = {}) {
    const capacity = options.maxCachedStatements ?? 512;
    if (!Number.isSafeInteger(capacity) || capacity < 0) {
      throw new RangeError("maxCachedStatements must be a non-negative safe integer");
    }
    this.maxCachedStatements = capacity;
    this.db = db;
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
  }

  exec(sql: string): void {
    this.assertOpen();
    // Schema-changing SQL can invalidate previously prepared statements.
    this.statements.clear();
    this.db.exec(sql);
  }

  /** Release cached statements and close the database if the supplied handle supports it. */
  close(): void {
    if (this.closed) return;
    this.statements.clear();
    this.closed = true;
    this.db.close?.();
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("NodeSqliteAdapter is closed");
  }

  private statement(sql: string): ReturnType<NodeDatabaseSyncLike["prepare"]> {
    this.assertOpen();
    const cached = this.statements.get(sql);
    if (cached) {
      this.statements.delete(sql);
      this.statements.set(sql, cached);
      return cached;
    }
    const prepared = this.db.prepare(sql);
    if (this.maxCachedStatements > 0) {
      if (this.statements.size >= this.maxCachedStatements) {
        this.statements.delete(this.statements.keys().next().value!);
      }
      this.statements.set(sql, prepared);
    }
    return prepared;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T[] {
    return this.statement(sql).all(...params) as T[];
  }

  first<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T | null {
    const row = this.statement(sql).get(...params);
    return (row as T | undefined) ?? null;
  }

  run(sql: string, ...params: SqlParam[]): { changes: number; lastInsertRowid?: number } {
    const res = this.statement(sql).run(...params);
    return {
      changes: Number(res.changes),
      lastInsertRowid: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : undefined,
    };
  }

  transaction<T>(fn: () => T): T {
    this.assertOpen();
    const isOuter = this.txDepth === 0;
    this.txDepth++;
    if (isOuter) this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      if (isOuter) this.db.exec("COMMIT");
      return result;
    } catch (err) {
      if (isOuter) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* ignore rollback error */
        }
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }
}

/* ==================== 2. Cloudflare Durable Objects SqlStorage Adapter ==================== */

export interface DoSqlStorageLike {
  exec(sql: string, ...bindings: unknown[]): {
    toArray(): Record<string, unknown>[];
    rowsWritten?: number;
  };
}

export interface DoStorageLike {
  sql: DoSqlStorageLike;
  transactionSync<T>(closure: () => T): T;
}

export class DurableObjectSqlAdapter implements SqlAdapter {
  private readonly storage: DoStorageLike;
  private txDepth = 0;

  constructor(storage: DoStorageLike) {
    this.storage = storage;
  }

  exec(sql: string): void {
    // Strip `--` comments cleanly before splitting multi-statement DDL for DO SqlStorage
    const cleaned = sql.replace(/--[^\n]*/g, "");
    const stmts = cleaned
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    for (const stmt of stmts) {
      this.storage.sql.exec(stmt);
    }
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T[] {
    const rows = this.storage.sql.exec(sql, ...params).toArray();
    return rows.map((r) => normalizeDoRow(r) as T);
  }

  first<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T | null {
    const rows = this.storage.sql.exec(sql, ...params).toArray();
    return rows.length > 0 ? (normalizeDoRow(rows[0]!) as T) : null;
  }

  run(sql: string, ...params: SqlParam[]): { changes: number; lastInsertRowid?: number } {
    const cur = this.storage.sql.exec(sql, ...params);
    const rows = cur.toArray();
    const lastId = rows[0] && typeof rows[0].id === "number" ? rows[0].id : undefined;
    return { changes: cur.rowsWritten ?? rows.length, lastInsertRowid: lastId };
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.txDepth++;
    try {
      return this.storage.transactionSync(fn);
    } finally {
      this.txDepth--;
    }
  }
}

function normalizeDoRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof ArrayBuffer ? new Uint8Array(v) : v;
  }
  return out;
}

/* ==================== 3. In-Memory BlobStore (Tests & Local Benchmarks) ==================== */

export class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, Uint8Array>();
  puts = 0;
  gets = 0;
  deletes = 0;
  dedupSkips = 0;
  bytesWritten = 0;
  bytesRead = 0;

  async get(key: string): Promise<Uint8Array | null> {
    this.gets++;
    const buf = this.objects.get(key);
    if (!buf) return null;
    this.bytesRead += buf.byteLength;
    return new Uint8Array(buf);
  }

  async put(key: string, data: Uint8Array, opts?: BlobPutOptions): Promise<BlobPutResult> {
    this.puts++;
    if (opts?.onlyIfAbsent && this.objects.has(key)) {
      this.dedupSkips++;
      return { key, size: data.byteLength, written: false };
    }
    const copy = new Uint8Array(data);
    this.objects.set(key, copy);
    this.bytesWritten += copy.byteLength;
    return { key, size: copy.byteLength, written: true };
  }

  async head(key: string): Promise<{ size: number } | null> {
    const buf = this.objects.get(key);
    return buf ? { size: buf.byteLength } : null;
  }

  async delete(key: string): Promise<void> {
    this.deletes++;
    this.objects.delete(key);
  }

  async list(prefix: string): Promise<{ key: string; size: number }[]> {
    const out: { key: string; size: number }[] = [];
    for (const [k, v] of this.objects.entries()) {
      if (k.startsWith(prefix)) out.push({ key: k, size: v.byteLength });
    }
    return out;
  }

  totalBytes(): number {
    let sum = 0;
    for (const v of this.objects.values()) sum += v.byteLength;
    return sum;
  }
}

/* ==================== 4. Cloudflare R2 Binding BlobStore ==================== */

export interface R2BucketLike {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; size: number } | null>;
  head(key: string): Promise<{ size: number } | null>;
  put(
    key: string,
    value: ArrayBuffer | Uint8Array,
    options?: {
      onlyIf?: { etagDoesNotMatch?: string };
      httpMetadata?: { contentType?: string; cacheControl?: string };
    },
  ): Promise<{ size: number } | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: { key: string; size: number }[];
    truncated: boolean;
    cursor?: string;
  }>;
}

export class R2BlobStore implements BlobStore {
  private readonly bucket: R2BucketLike;

  constructor(bucket: R2BucketLike) {
    this.bucket = bucket;
  }

  async get(key: string): Promise<Uint8Array | null> {
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }

  async put(key: string, data: Uint8Array, opts?: BlobPutOptions): Promise<BlobPutResult> {
    const res = await this.bucket.put(key, data, {
      onlyIf: opts?.onlyIfAbsent ? { etagDoesNotMatch: "*" } : undefined,
      httpMetadata: {
        contentType: opts?.contentType ?? "application/octet-stream",
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
    return { key, size: data.byteLength, written: res !== null };
  }

  async head(key: string): Promise<{ size: number } | null> {
    const h = await this.bucket.head(key);
    return h ? { size: h.size } : null;
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(key);
  }

  async list(prefix: string): Promise<{ key: string; size: number }[]> {
    const out: { key: string; size: number }[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, cursor, limit: 1000 });
      for (const o of page.objects) out.push({ key: o.key, size: o.size });
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return out;
  }
}

/* ==================== 5. Zero-Dependency AWS SigV4 S3 / R2 HTTP BlobStore ==================== */

export interface S3BlobStoreConfig {
  endpoint: string; // e.g. https://<account>.r2.cloudflarestorage.com
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string; // defaults to "auto" (Cloudflare R2)
}

async function hmacSha256(key: Uint8Array, msg: string): Promise<Uint8Array> {
  const keyBuf = key.byteOffset === 0 && key.byteLength === key.buffer.byteLength
    ? (key.buffer as ArrayBuffer)
    : key.slice().buffer;
  const cryptoKey = await crypto.subtle.importKey("raw", keyBuf, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(msg));
  return new Uint8Array(sig);
}

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export class S3HttpBlobStore implements BlobStore {
  private readonly cfg: Required<S3BlobStoreConfig>;

  constructor(cfg: S3BlobStoreConfig) {
    this.cfg = {
      ...cfg,
      endpoint: cfg.endpoint.replace(/\/+$/, ""),
      region: cfg.region ?? "auto",
    };
  }

  private async signedFetch(
    method: string,
    key: string,
    body?: Uint8Array,
    extraHeaders?: Record<string, string>,
    query = "",
  ): Promise<Response> {
    const encodedKey = key
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const canonicalUri = `/${encodeURIComponent(this.cfg.bucket)}/${encodedKey}`;
    const url = `${this.cfg.endpoint}${canonicalUri}${query ? `?${query}` : ""}`;
    const host = new URL(this.cfg.endpoint).host;

    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = body ? await sha256Hex(body) : EMPTY_SHA256;

    const headers: Record<string, string> = {
      host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      ...extraHeaders,
    };

    const sortedKeys = Object.keys(headers)
      .map((k) => k.toLowerCase())
      .sort();
    const lowerMap = new Map<string, string>();
    for (const [k, v] of Object.entries(headers)) lowerMap.set(k.toLowerCase(), v.trim());

    const canonicalHeaders = sortedKeys.map((k) => `${k}:${lowerMap.get(k)}\n`).join("");
    const signedHeaders = sortedKeys.join(";");
    const canonicalRequest = [method, canonicalUri, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");

    const credentialScope = `${dateStamp}/${this.cfg.region}/s3/aws4_request`;
    const reqHash = await sha256Hex(new TextEncoder().encode(canonicalRequest));
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, reqHash].join("\n");

    const kDate = await hmacSha256(new TextEncoder().encode(`AWS4${this.cfg.secretAccessKey}`), dateStamp);
    const kRegion = await hmacSha256(kDate, this.cfg.region);
    const kService = await hmacSha256(kRegion, "s3");
    const kSigning = await hmacSha256(kService, "aws4_request");
    const signature = toHex(await hmacSha256(kSigning, stringToSign));

    const fetchHeaders: Record<string, string> = {};
    for (const [k, v] of lowerMap.entries()) {
      if (k !== "host") fetchHeaders[k] = v;
    }
    fetchHeaders.authorization =
      `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const bodyInit = body
      ? (body.byteOffset === 0 && body.byteLength === body.buffer.byteLength
        ? (body.buffer as ArrayBuffer)
        : body.slice().buffer)
      : undefined;
    return fetch(url, { method, headers: fetchHeaders, body: bodyInit });
  }

  async get(key: string): Promise<Uint8Array | null> {
    const res = await this.signedFetch("GET", key);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3 GET ${key} failed: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async put(key: string, data: Uint8Array, opts?: BlobPutOptions): Promise<BlobPutResult> {
    const extra: Record<string, string> = {
      "content-type": opts?.contentType ?? "application/octet-stream",
    };
    if (opts?.onlyIfAbsent) extra["if-none-match"] = "*";
    const res = await this.signedFetch("PUT", key, data, extra);
    if (opts?.onlyIfAbsent && res.status === 412) {
      return { key, size: data.byteLength, written: false };
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`S3 PUT ${key} failed: HTTP ${res.status} ${txt.slice(0, 200)}`);
    }
    return { key, size: data.byteLength, written: true };
  }

  async head(key: string): Promise<{ size: number } | null> {
    const res = await this.signedFetch("HEAD", key);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3 HEAD ${key} failed: HTTP ${res.status}`);
    return { size: Number(res.headers.get("content-length") ?? 0) };
  }

  async delete(key: string): Promise<void> {
    const res = await this.signedFetch("DELETE", key);
    if (!res.ok && res.status !== 404) {
      throw new Error(`S3 DELETE ${key} failed: HTTP ${res.status}`);
    }
  }
}

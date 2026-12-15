import { DatabaseSync } from "node:sqlite";
import {
  LinuxVfsEngine,
  MemoryBlobStore,
  NodeSqliteAdapter,
  type BlobPutOptions,
  type BlobPutResult,
  type BlobStore,
  type PartialMcpfsConfig,
  type VfsOptions,
} from "../../src/index.ts";

/**
 * Shared test fixtures for the engine.
 *
 * Every knob a test might want to turn is an option here, so tests stay short and
 * the defaults live in one place. Pass your own `db`, `blobs` or `clock` to share
 * them between engines (two workspaces on one bucket, two engines on one SQLite file).
 */
export interface TestEngineOptions {
  workspaceId?: string;
  tenantId?: string;
  config?: PartialMcpfsConfig;
  /** Reuse a SQLite database (defaults to a fresh `:memory:` database). */
  db?: DatabaseSync;
  /** Reuse or wrap a blob store (defaults to a fresh MemoryBlobStore). */
  blobs?: BlobStore;
  /** Start time for the fake clock, in ms. */
  startMs?: number;
  extra?: Partial<VfsOptions>;
}

export interface TestClock {
  now: () => number;
  advance(ms: number): void;
  set(ms: number): void;
}

export function createClock(startMs = 1_700_000_000_000): TestClock {
  let t = startMs;
  return {
    now: () => t,
    advance(ms) {
      t += ms;
    },
    set(ms) {
      t = ms;
    },
  };
}

export function createTestEngine(opts: TestEngineOptions = {}) {
  const db = opts.db ?? new DatabaseSync(":memory:");
  const sql = new NodeSqliteAdapter(db);
  const memoryBlobs = opts.blobs ? null : new MemoryBlobStore();
  const blobs = opts.blobs ?? memoryBlobs!;
  const clock = createClock(opts.startMs);
  const vfs = new LinuxVfsEngine({
    workspaceId: opts.workspaceId ?? "test-ws",
    tenantId: opts.tenantId,
    sql,
    blobs,
    now: clock.now,
    config: opts.config,
    ...opts.extra,
  });
  return { vfs, db, sql, blobs, memoryBlobs, clock };
}

/** Deterministic pseudo-random bytes (xorshift32) so CAS tests are reproducible. */
export function seededBytes(size: number, seed = 1337): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

export interface BlobHooks {
  beforeGet?(key: string): Promise<void> | void;
  beforePut?(key: string, data: Uint8Array, opts?: BlobPutOptions): Promise<void> | void;
  beforeDelete?(key: string): Promise<void> | void;
}

/**
 * Wraps a blob store so a test can pause, slow down or fail individual calls.
 * Used to reproduce races (gc vs. write) and network failures deterministically.
 */
export function hookedBlobStore(inner: BlobStore, hooks: BlobHooks): BlobStore {
  return {
    async get(key) {
      await hooks.beforeGet?.(key);
      return inner.get(key);
    },
    async put(key, data, o): Promise<BlobPutResult> {
      await hooks.beforePut?.(key, data, o);
      return inner.put(key, data, o);
    },
    head: (key) => inner.head(key),
    async delete(key) {
      await hooks.beforeDelete?.(key);
      return inner.delete(key);
    },
    list: inner.list ? (prefix) => inner.list!(prefix) : undefined,
  };
}

/** A promise you can resolve from outside, for ordering async steps in race tests. */
export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

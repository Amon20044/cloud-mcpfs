import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_MCPFS_CONFIG,
  LinuxVfsEngine,
  LocalSqliteFtsAdapter,
  MemoryBlobStore,
  NodeSqliteAdapter,
  PosixError,
  type PartialMcpfsConfig,
} from "../../packages/core/src/index.ts";
import { FsModel, WorkspaceModel, depthOf, firstDiff, isUnder, parentOf, sameBytes } from "./model.ts";
import { Rng, bytesFor } from "./rng.ts";

/* ------------------------------------------------------------------ */
/* Concrete, JSON-serialisable operations                              */
/* ------------------------------------------------------------------ */

/** File content is described, not stored, so traces stay small and replayable. */
export type Content =
  | { k: "bin"; seed: number; size: number }
  | { k: "text"; token: string; lines: number; seed: number };

export type NegKind = "mkdir-exists" | "read-missing" | "read-dir" | "write-under-file" | "rmdir-nonempty" | "rename-into-self";

export type Op =
  | { t: "mkdir"; b: string; path: string }
  | { t: "write"; b: string; path: string; c: Content }
  | { t: "append"; b: string; path: string; c: Content }
  | { t: "pwrite"; b: string; path: string; offset: number; c: Content }
  | { t: "truncate"; b: string; path: string; len: number }
  | { t: "rm"; b: string; path: string }
  | { t: "rename"; b: string; from: string; to: string }
  | { t: "copy"; b: string; from: string; to: string }
  | { t: "fork"; from: string; to: string }
  | { t: "forkChain"; from: string; prefix: string; levels: number }
  | { t: "deleteBranch"; b: string }
  | { t: "snapshot"; b: string; name: string }
  | { t: "restore"; name: string }
  | { t: "gc" }
  | { t: "gcRace"; b: string; path: string; c: Content; prep: boolean; gcFirst: boolean }
  | { t: "concurrentAppend"; b: string; path: string; cs: Content[] }
  | { t: "corruptBlob"; pick: number; row: boolean }
  | { t: "crossWorkspace"; path: string; c: Content }
  | { t: "search"; b: string; token: string }
  | { t: "expectError"; b: string; kind: NegKind; path: string }
  | { t: "verify" };

export function materialize(c: Content): Uint8Array {
  if (c.k === "bin") return bytesFor(c.seed, c.size);
  const r = new Rng(c.seed);
  const words = ["alpha", "beta", "gamma", "delta", "agent", "memory", "branch", "chunk", "inode", "fork"];
  const lines = [`${c.token} marker`];
  for (let i = 1; i < c.lines; i++) lines.push(Array.from({ length: r.int(3, 9) }, () => r.pick(words)).join(" "));
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

/* ------------------------------------------------------------------ */
/* Features: each one can be switched off to step around a known bug   */
/* ------------------------------------------------------------------ */

/** The engine's default `maxForkDepth`: a fork deeper than this fails with EMLINK. */
const MAX_FORK_DEPTH = 256;

export interface Features {
  /** Directory trees deeper than 64 levels (ISS-01). */
  deepPaths: boolean;
  /** gc running while a write is uploading chunks (ISS-02). */
  gcRace: boolean;
  /** Deleting a stored chunk and checking reads fail loudly (ISS-03). */
  corruptBlob: boolean;
  /** Two workspaces in one tenant sharing a bucket, gc in one (ISS-04). */
  crossWorkspace: boolean;
  /** Fork chains deeper than 128 levels (ISS-05). */
  deepForks: boolean;
  /** Full-text search must reflect renames, copies, restores (ISS-13). */
  search: boolean;
  /** Concurrent appends to one file must all land (ISS-14). */
  concurrentAppend: boolean;
  /** MCP tool failures must come back as isError results (ISS-16). */
  mcpIsError: boolean;
  /** The MCP handler must survive any JSON value as a request (ISS-28). */
  mcpEnvelope: boolean;
}

export const ALL_FEATURES: Features = {
  deepPaths: true,
  gcRace: true,
  corruptBlob: true,
  crossWorkspace: true,
  deepForks: true,
  search: true,
  concurrentAppend: true,
  mcpIsError: true,
  mcpEnvelope: true,
};

/* ------------------------------------------------------------------ */
/* Findings                                                            */
/* ------------------------------------------------------------------ */

export type FindingKind = "mismatch" | "unexpected-error" | "missing-error" | "wrong-error" | "crash" | "protocol";

export class Finding extends Error {
  readonly kind: FindingKind;
  constructor(kind: FindingKind, message: string) {
    super(message);
    this.name = "Finding";
    this.kind = kind;
  }
}

/* ------------------------------------------------------------------ */
/* Engine configuration, randomised per seed                           */
/* ------------------------------------------------------------------ */

export interface EngineProfile {
  inlineThresholdBytes: number;
  cdcMinSize: number;
  cdcAvgSize: number;
  cdcMaxSize: number;
  hotCacheMaxBytes: number;
  fts: boolean;
}

export function pickProfile(rng: Rng): EngineProfile {
  // Small chunk sizes so a few KiB of data already spans many chunks, which is
  // where dedupe, refcounting and gc get interesting.
  const cdc = rng.pick([
    [256, 1024, 4096],
    [512, 2048, 8192],
    [1024, 4096, 16384],
    [4096, 16384, 65536],
  ] as const);
  return {
    inlineThresholdBytes: rng.pick([0, 64, 512, 4096, 16384]),
    cdcMinSize: cdc[0],
    cdcAvgSize: cdc[1],
    cdcMaxSize: cdc[2],
    hotCacheMaxBytes: rng.pick([0, 4096, 1 << 20]),
    fts: rng.bool(0.8),
  };
}

/* ------------------------------------------------------------------ */
/* Harness: one engine, one model, one blob store                      */
/* ------------------------------------------------------------------ */

const NAMES = ["a", "b", "c", "docs", "src", "notes", "lib", "x"];
const FILES = ["f1.bin", "f2.bin", "note.md", "data.json", "log.txt", "main.ts"];
const SHARED_SEEDS = [11, 22, 33, 44, 55, 66, 77, 88]; // reused so files share chunks

export class Harness {
  readonly db = new DatabaseSync(":memory:");
  readonly blobs = new MemoryBlobStore();
  readonly vfs: LinuxVfsEngine;
  readonly model: WorkspaceModel;
  /** Files in a second workspace of the same tenant that shares the bucket (ISS-04). */
  neighbour?: { vfs: LinuxVfsEngine; files: Map<string, Uint8Array> };
  private clockMs = 1_700_000_000_000;
  private counter = 0;
  readonly tokens = new Map<string, string>(); // token -> "branch:path" of the file that holds it
  /** Tokens that exist in exactly one file, the one a plain write put them in. */
  readonly directTokens = new Set<string>();
  private readonly writtenAt = new Map<string, string>();

  readonly profile: EngineProfile;
  readonly features: Features;

  constructor(profile: EngineProfile, features: Features) {
    this.profile = profile;
    this.features = features;
    const sql = new NodeSqliteAdapter(this.db);
    this.vfs = new LinuxVfsEngine({
      workspaceId: "stress",
      tenantId: "stress-tenant",
      sql,
      blobs: this.blobs,
      searchIndex: profile.fts ? new LocalSqliteFtsAdapter(sql) : null,
      now: () => this.clockMs,
      config: this.engineConfig(),
    });
    this.model = new WorkspaceModel(this.vfs.config.defaultBranch);
  }

  private engineConfig(): PartialMcpfsConfig {
    const p = this.profile;
    return {
      tenantId: "stress-tenant",
      inlineThresholdBytes: p.inlineThresholdBytes,
      cdcMinSize: p.cdcMinSize,
      cdcAvgSize: p.cdcAvgSize,
      cdcMaxSize: p.cdcMaxSize,
      hotCacheMaxBytes: p.hotCacheMaxBytes,
    };
  }

  tick(ms = 1000): void {
    this.clockMs += ms;
  }

  /* ---------------- generation ---------------- */

  generate(rng: Rng): Op {
    const m = this.model;
    const branches = [...m.branches.keys()];
    const b = rng.bool(0.6) ? m.defaultBranch : rng.pick(branches);
    const fs = m.branches.get(b)!;
    const files = fs.files();
    const dirs = fs.dirs();
    const f = this.features;
    const content = (): Content =>
      rng.bool(0.25)
        ? { k: "text", token: `tok${(this.counter++).toString(36)}x${rng.int(0, 1e6).toString(36)}`, lines: rng.int(1, 40), seed: rng.u32() }
        : { k: "bin", seed: rng.bool(0.6) ? rng.pick(SHARED_SEEDS) : rng.u32(), size: rng.logSize(1, 96 * 1024) };
    const freshPath = (dir: string, pool: string[]) => {
      for (let i = 0; i < 6; i++) {
        const p = (dir === "/" ? "" : dir) + "/" + rng.pick(pool) + (i > 2 ? `-${rng.int(0, 99)}` : "");
        if (!fs.get(p)) return p;
      }
      return (dir === "/" ? "" : dir) + `/n${this.counter++}`;
    };
    const maxDepth = f.deepPaths ? 80 : 60;
    const shallowDirs = dirs.filter((d) => depthOf(d) < maxDepth - 1);

    const kind = rng.weighted<Op["t"]>([
      ["mkdir", 10],
      ["write", 22],
      ["append", files.length ? 6 : 0],
      ["pwrite", files.length ? 5 : 0],
      ["truncate", files.length ? 3 : 0],
      ["rm", files.length + dirs.length > 1 ? 6 : 0],
      ["rename", files.length ? 5 : 0],
      ["copy", files.length ? 5 : 0],
      ["fork", branches.length < 24 ? 4 : 0],
      ["forkChain", f.deepForks ? 0.8 : 0],
      ["deleteBranch", branches.length > 1 ? 1.5 : 0],
      ["snapshot", 2.5],
      ["restore", m.snapshots.size ? 2 : 0],
      ["gc", 4],
      ["gcRace", f.gcRace ? 2 : 0],
      ["concurrentAppend", f.concurrentAppend && files.length ? 2 : 0],
      ["corruptBlob", f.corruptBlob && this.blobs.objects.size ? 1 : 0],
      ["crossWorkspace", f.crossWorkspace ? 1 : 0],
      ["search", this.profile.fts && (f.search ? this.tokens.size : this.directTokens.size) ? 3 : 0],
      ["expectError", 4],
      ["verify", 1],
    ]);

    switch (kind) {
      case "mkdir": {
        const base = rng.pick(shallowDirs.length ? shallowDirs : ["/"]);
        const extra = f.deepPaths && rng.bool(0.15) ? rng.int(60, 75) : rng.int(1, 3);
        let p = base;
        for (let i = 0; i < extra && depthOf(p) < maxDepth; i++) p = (p === "/" ? "" : p) + "/" + rng.pick(NAMES);
        if (fs.isFile(p) || [...fileAncestors(fs, p)].length) return { t: "verify" };
        return { t: "mkdir", b, path: p };
      }
      case "write": {
        const overwrite = files.length > 0 && rng.bool(0.3);
        const open = dirs.filter((d) => depthOf(d) < maxDepth);
        // With deep paths on, aim a share of writes at the deepest folder, big enough to be chunked.
        if (!overwrite && f.deepPaths && rng.bool(0.3)) {
          const deepest = open.reduce((a, c) => (depthOf(c) > depthOf(a) ? c : a));
          if (depthOf(deepest) > 64) {
            return { t: "write", b, path: freshPath(deepest, FILES), c: { k: "bin", seed: rng.u32(), size: rng.int(4 * 1024, 64 * 1024) } };
          }
        }
        const path = overwrite ? rng.pick(files) : freshPath(rng.pick(open), FILES);
        return { t: "write", b, path, c: content() };
      }
      case "append":
        return { t: "append", b, path: rng.pick(files), c: content() };
      case "pwrite": {
        const path = rng.pick(files);
        const size = (fs.get(path) as { data: Uint8Array }).data.byteLength;
        return { t: "pwrite", b, path, offset: rng.int(0, size + 16), c: { k: "bin", seed: rng.u32(), size: rng.logSize(1, 8192) } };
      }
      case "truncate": {
        const path = rng.pick(files);
        const size = (fs.get(path) as { data: Uint8Array }).data.byteLength;
        return { t: "truncate", b, path, len: rng.int(0, size + 64) };
      }
      case "rm": {
        const victims = [...files, ...dirs.filter((d) => d !== "/")];
        return { t: "rm", b, path: rng.pick(victims) };
      }
      case "rename": {
        const from = rng.bool(0.8) || dirs.length < 2 ? rng.pick(files) : rng.pick(dirs.filter((d) => d !== "/"));
        const targets = dirs.filter((d) => d !== from && !isUnder(d, from) && depthOf(d) < maxDepth);
        if (!targets.length) return { t: "verify" };
        return { t: "rename", b, from, to: freshPath(rng.pick(targets), [...FILES, ...NAMES]) };
      }
      case "copy": {
        const from = rng.pick(files);
        return { t: "copy", b, from, to: freshPath(rng.pick(dirs.filter((d) => depthOf(d) < maxDepth)), FILES) };
      }
      case "fork": {
        const maxFork = f.deepForks ? 1000 : 100;
        const candidates = branches.filter((x) => m.forkDepth(x) < maxFork);
        if (!candidates.length) return { t: "verify" };
        // Prefer extending the deepest chain now and then, so depth grows.
        const from = rng.bool(0.3) ? candidates.reduce((a, c) => (m.forkDepth(c) > m.forkDepth(a) ? c : a)) : rng.pick(candidates);
        return { t: "fork", from, to: `br${this.counter++}` };
      }
      case "forkChain": {
        const from = branches.reduce((a, c) => (m.forkDepth(c) > m.forkDepth(a) ? c : a));
        return { t: "forkChain", from, prefix: `ch${this.counter++}`, levels: rng.int(60, 140) };
      }
      case "deleteBranch": {
        const leaves = branches.filter((x) => x !== m.defaultBranch && !m.hasChildren(x) && !m.hasSnapshots(x));
        if (!leaves.length) return { t: "verify" };
        return { t: "deleteBranch", b: rng.pick(leaves) };
      }
      case "snapshot":
        return { t: "snapshot", b, name: `s${this.counter++}` };
      case "restore":
        return { t: "restore", name: rng.pick([...m.snapshots.keys()]) };
      case "gc":
        return { t: "gc" };
      case "gcRace": {
        const path = freshPath(rng.pick(dirs.filter((d) => depthOf(d) < maxDepth)), FILES);
        return {
          t: "gcRace",
          b,
          path,
          c: { k: "bin", seed: rng.pick(SHARED_SEEDS), size: rng.int(8 * 1024, 64 * 1024) },
          prep: rng.bool(0.7),
          gcFirst: rng.bool(0.5),
        };
      }
      case "concurrentAppend":
        return {
          t: "concurrentAppend",
          b,
          path: rng.pick(files),
          cs: Array.from({ length: rng.int(2, 5) }, () => ({ k: "bin", seed: rng.u32(), size: rng.int(1, 2048) }) as Content),
        };
      case "corruptBlob":
        return { t: "corruptBlob", pick: rng.u32(), row: rng.bool(0.6) };
      case "crossWorkspace":
        return { t: "crossWorkspace", path: `/shared/n${this.counter++}.bin`, c: { k: "bin", seed: rng.pick(SHARED_SEEDS), size: rng.int(4 * 1024, 48 * 1024) } };
      case "search":
        return { t: "search", b, token: rng.pick([...(f.search ? this.tokens.keys() : this.directTokens)]) };
      case "expectError": {
        const kinds: NegKind[] = ["mkdir-exists", "read-missing"];
        if (dirs.length > 1) kinds.push("read-dir", "rename-into-self");
        if (files.length) kinds.push("write-under-file");
        if (dirs.some((d) => d !== "/" && fs.children(d).length)) kinds.push("rmdir-nonempty");
        const kind = rng.pick(kinds);
        const nonRoot = dirs.filter((d) => d !== "/");
        const path =
          kind === "mkdir-exists" ? rng.pick(dirs.length > 1 ? nonRoot : files.length ? files : ["/"])
          : kind === "read-missing" ? `/missing-${this.counter++}/x`
          : kind === "read-dir" ? rng.pick(nonRoot)
          : kind === "write-under-file" ? rng.pick(files) + "/child.txt"
          : kind === "rmdir-nonempty" ? rng.pick(nonRoot.filter((d) => fs.children(d).length))
          : rng.pick(nonRoot);
        if (path === "/") return { t: "verify" };
        return { t: "expectError", b, kind, path };
      }
      case "verify":
        return { t: "verify" };
    }
  }

  /* ---------------- execution ---------------- */

  /**
   * Runs one op against the engine and the model, then checks what the op touched.
   * Returns false when the op's preconditions do not hold (only happens while
   * replaying or shrinking a trace), so the op is skipped on both sides.
   */
  async apply(op: Op): Promise<boolean> {
    if (!this.allowed(op)) return false;
    this.tick();
    const m = this.model;
    const fsOf = (b: string) => m.branches.get(b);
    const call = async <T>(what: string, fn: () => T | Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        throw new Finding("unexpected-error", `${what} threw ${describe(err)}`);
      }
    };

    switch (op.t) {
      case "mkdir": {
        const fs = fsOf(op.b);
        if (!fs || fs.isFile(op.path) || [...fileAncestors(fs, op.path)].length) return false;
        await call(`mkdir -p ${op.path}`, () => this.vfs.mkdir(op.path, { branch: op.b, recursive: true }));
        fs.mkdirp(op.path);
        await this.checkDir(op.b, parentOf(op.path));
        return true;
      }
      case "write": {
        const fs = fsOf(op.b);
        if (!fs || !fs.isDir(parentOf(op.path)) || fs.isDir(op.path)) return false;
        const data = materialize(op.c);
        await call(`write ${op.path}`, () => this.vfs.writeFile(op.path, data, { branch: op.b }));
        fs.write(op.path, data);
        if (op.c.k === "text") this.writtenAt.set(op.c.token, `${op.b}:${op.path}`);
        await this.checkFile(op.b, op.path);
        return true;
      }
      case "append": {
        const fs = fsOf(op.b);
        if (!fs?.isFile(op.path)) return false;
        const add = materialize(op.c);
        await call(`append ${op.path}`, () => this.vfs.appendFile(op.path, add, { branch: op.b }));
        fs.write(op.path, concat((fs.get(op.path) as { data: Uint8Array }).data, add));
        await this.checkFile(op.b, op.path);
        return true;
      }
      case "pwrite": {
        const fs = fsOf(op.b);
        if (!fs?.isFile(op.path)) return false;
        const chunk = materialize(op.c);
        await call(`pwrite ${op.path}@${op.offset}`, () => this.vfs.pwrite(op.path, chunk, op.offset, { branch: op.b }));
        const old = (fs.get(op.path) as { data: Uint8Array }).data;
        const next = new Uint8Array(Math.max(old.byteLength, op.offset + chunk.byteLength));
        next.set(old);
        next.set(chunk, op.offset);
        fs.write(op.path, next);
        await this.checkFile(op.b, op.path);
        return true;
      }
      case "truncate": {
        const fs = fsOf(op.b);
        if (!fs?.isFile(op.path)) return false;
        await call(`truncate ${op.path} ${op.len}`, () => this.vfs.truncate(op.path, op.len, { branch: op.b }));
        const old = (fs.get(op.path) as { data: Uint8Array }).data;
        const next = new Uint8Array(op.len);
        next.set(old.subarray(0, Math.min(op.len, old.byteLength)));
        fs.write(op.path, next);
        // Growing a file pads it with NUL bytes, which can turn a text file into one
        // that search treats as binary, so the expected tokens change too.
        this.syncTokens();
        await this.checkFile(op.b, op.path);
        return true;
      }
      case "rm": {
        const fs = fsOf(op.b);
        if (!fs?.get(op.path) || op.path === "/") return false;
        await call(`rm -r ${op.path}`, () => this.vfs.rm(op.path, { branch: op.b, recursive: true }));
        fs.remove(op.path);
        await this.expectMissing(op.b, op.path);
        await this.checkDir(op.b, parentOf(op.path));
        return true;
      }
      case "rename": {
        const fs = fsOf(op.b);
        if (!fs?.get(op.from) || fs.get(op.to) || !fs.isDir(parentOf(op.to)) || isUnder(op.to, op.from) || op.from === "/") return false;
        await call(`mv ${op.from} ${op.to}`, () => this.vfs.rename(op.from, op.to, { branch: op.b }));
        fs.rename(op.from, op.to);
        await this.expectMissing(op.b, op.from);
        await this.checkTree(op.b, op.to);
        return true;
      }
      case "copy": {
        const fs = fsOf(op.b);
        if (!fs?.isFile(op.from) || fs.get(op.to) || !fs.isDir(parentOf(op.to))) return false;
        await call(`cp ${op.from} ${op.to}`, () => this.vfs.copyFile(op.from, op.to, { branch: op.b }));
        fs.write(op.to, (fs.get(op.from) as { data: Uint8Array }).data);
        await this.checkFile(op.b, op.to);
        await this.checkFile(op.b, op.from);
        return true;
      }
      case "fork": {
        const src = fsOf(op.from);
        if (!src || m.branches.has(op.to)) return false;
        if (m.forkDepth(op.from) >= MAX_FORK_DEPTH) {
          await this.expectError(`fork ${op.from} -> ${op.to} past maxForkDepth`, ["EMLINK"], () => this.vfs.fork(op.from, op.to));
          return true;
        }
        await call(`fork ${op.from} -> ${op.to}`, () => this.vfs.fork(op.from, op.to));
        m.branches.set(op.to, src.clone());
        m.parents.set(op.to, op.from);
        await this.checkTree(op.to, "/");
        return true;
      }
      case "forkChain": {
        let from = op.from;
        if (!fsOf(from)) return false;
        for (let i = 0; i < op.levels; i++) {
          const to = `${op.prefix}.${i}`;
          if (m.branches.has(to)) return false;
          if (m.forkDepth(from) >= MAX_FORK_DEPTH) {
            // The engine refuses a fork past maxForkDepth instead of building a branch that reads wrong.
            await this.expectError(`fork ${from} -> ${to} past maxForkDepth`, ["EMLINK"], () => this.vfs.fork(from, to));
            break;
          }
          await call(`fork ${from} -> ${to} (chain level ${m.forkDepth(from) + 1})`, () => this.vfs.fork(from, to));
          m.branches.set(to, fsOf(from)!.clone());
          m.parents.set(to, from);
          from = to;
        }
        // Write on the deepest branch, then read everything back through the whole chain.
        const deepest = fsOf(from)!;
        const path = `/chain-${op.prefix}.txt`;
        const data = new TextEncoder().encode(`written at fork depth ${m.forkDepth(from)}\n`);
        await call(`write ${path} on ${from}`, () => this.vfs.writeFile(path, data, { branch: from }));
        deepest.write(path, data);
        await this.checkTree(from, "/");
        return true;
      }
      case "deleteBranch": {
        if (!fsOf(op.b) || op.b === m.defaultBranch || m.hasChildren(op.b) || m.hasSnapshots(op.b)) return false;
        await call(`deleteBranch ${op.b}`, () => this.vfs.deleteBranch(op.b));
        m.branches.delete(op.b);
        m.parents.delete(op.b);
        for (const [tok, where] of this.tokens) if (where.startsWith(op.b + ":")) this.tokens.delete(tok);
        return true;
      }
      case "snapshot": {
        const fs = fsOf(op.b);
        if (!fs || m.snapshots.has(op.name)) return false;
        const info = await call(`snapshot ${op.name} of ${op.b}`, () => this.vfs.snapshot(op.name, { branch: op.b }));
        m.snapshots.set(op.name, { branch: op.b, seq: info.seq, fs: fs.clone() });
        return true;
      }
      case "restore": {
        const snap = m.snapshots.get(op.name);
        if (!snap || !fsOf(snap.branch)) return false;
        // A restore appends one revision that rewinds the branch. Forks taken after the
        // snapshot don't block it, keep their own files, and every snapshot survives it.
        const forks = [...m.parents].filter(([, parent]) => parent === snap.branch).map(([child]) => child);
        await call(`restore ${op.name}`, () => this.vfs.restore(op.name));
        m.branches.set(snap.branch, snap.fs.clone());
        const listed = new Set(this.vfs.listSnapshots().map((s) => s.name));
        for (const name of m.snapshots.keys()) {
          if (!listed.has(name)) throw new Finding("mismatch", `restore ${op.name} dropped snapshot ${name}`);
        }
        // Text on a restored branch got there by the restore, not by a direct write, so
        // only the ISS-13 check (feature "search") may search for it afterwards.
        for (const [tok, where] of [...this.writtenAt]) if (where.startsWith(`${snap.branch}:`)) this.writtenAt.delete(tok);
        this.syncTokens();
        await this.checkTree(snap.branch, "/");
        for (const child of forks) if (fsOf(child)) await this.checkTree(child, "/");
        return true;
      }
      case "gc": {
        await call("gc", () => this.vfs.gc({ gracePeriodMs: 0 }));
        await this.verifyAll({ cold: true });
        return true;
      }
      case "gcRace": {
        const fs = fsOf(op.b);
        if (!fs || !fs.isDir(parentOf(op.path)) || fs.get(op.path)) return false;
        const data = materialize(op.c);
        if (op.prep) {
          // Leave the same chunks behind unreferenced and past the grace period, so the
          // write below reuses blobs that this gc is about to sweep.
          const old = `${op.path}.old`;
          await call(`write ${old}`, () => this.vfs.writeFile(old, data, { branch: op.b }));
          await call(`rm ${old}`, () => this.vfs.rm(old, { branch: op.b }));
          this.tick(5000);
        }
        const write = () => this.vfs.writeFile(op.path, data, { branch: op.b });
        const sweep = () => this.vfs.gc({ gracePeriodMs: 0 });
        const [w, g] = op.gcFirst
          ? await Promise.allSettled([sweep(), write()]).then(([a, b]) => [b, a])
          : await Promise.allSettled([write(), sweep()]);
        if (w.status === "rejected") throw new Finding("unexpected-error", `write during gc threw ${describe(w.reason)}`);
        if (g.status === "rejected") throw new Finding("unexpected-error", `gc during write threw ${describe(g.reason)}`);
        fs.write(op.path, data);
        this.tick();
        await call("gc", () => this.vfs.gc({ gracePeriodMs: 0 }));
        await this.checkFile(op.b, op.path);
        await this.verifyCold();
        return true;
      }
      case "concurrentAppend": {
        const fs = fsOf(op.b);
        if (!fs?.isFile(op.path)) return false;
        const parts = op.cs.map(materialize);
        const before = (fs.get(op.path) as { data: Uint8Array }).data;
        const results = await Promise.allSettled(parts.map((p) => this.vfs.appendFile(op.path, p, { branch: op.b })));
        const failed = results.find((r) => r.status === "rejected");
        if (failed) throw new Finding("unexpected-error", `concurrent append threw ${describe((failed as PromiseRejectedResult).reason)}`);
        const got = await call(`read ${op.path}`, () => this.vfs.readFile(op.path, { branch: op.b }));
        const expectedLen = before.byteLength + parts.reduce((s, p) => s + p.byteLength, 0);
        if (got.byteLength !== expectedLen) {
          throw new Finding("mismatch", `${parts.length} concurrent appends to ${op.path}: length ${got.byteLength}, expected ${expectedLen} (updates lost)`);
        }
        // Appends may land in any order; the model takes the engine's order once it is
        // proven that every byte arrived.
        if (!sameBytes(got.subarray(0, before.byteLength), before)) throw new Finding("mismatch", `concurrent append changed existing bytes of ${op.path}`);
        fs.write(op.path, got);
        return true;
      }
      case "corruptBlob": {
        // Remove one stored piece (a chunk object, or one row of a file's chunk list),
        // then every read must return the right bytes or fail. Never wrong bytes.
        let label: string;
        let undo: () => void;
        if (op.row) {
          const rows = this.db.prepare("SELECT rowid AS rid, * FROM file_manifests ORDER BY content_hash, ord").all() as Record<string, unknown>[];
          if (!rows.length) return false;
          const row = rows[op.pick % rows.length]!;
          const { rid, ...cols } = row;
          this.db.prepare("DELETE FROM file_manifests WHERE rowid = ?").run(rid as number);
          label = `chunk-list row ${String(cols.ord)} of content ${String(cols.content_hash).slice(0, 12)}`;
          const names = Object.keys(cols);
          undo = () =>
            this.db
              .prepare(`INSERT INTO file_manifests (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
              .run(...(Object.values(cols) as (string | number | null | Uint8Array)[]));
        } else {
          const keys = [...this.blobs.objects.keys()].sort();
          if (!keys.length) return false;
          const key = keys[op.pick % keys.length]!;
          const saved = this.blobs.objects.get(key)!;
          this.blobs.objects.delete(key);
          label = `chunk ${key}`;
          undo = () => this.blobs.objects.set(key, saved);
        }
        try {
          const cold = this.coldEngine();
          for (const b of this.branchesToVerify()) {
            const fs = m.branches.get(b)!;
            for (const p of fs.files()) {
              let got: Uint8Array;
              try {
                got = await cold.readFile(p, { branch: b });
              } catch {
                continue; // failing loudly is correct
              }
              const want = (fs.get(p) as { data: Uint8Array }).data;
              if (!sameBytes(got, want)) {
                throw new Finding("mismatch", `${label} removed: ${b}:${p} read returned wrong data instead of an error (${firstDiff(got, want)})`);
              }
            }
          }
        } finally {
          undo();
        }
        await this.verifyAll();
        return true;
      }
      case "crossWorkspace": {
        if (!this.neighbour) {
          const db = new DatabaseSync(":memory:");
          this.neighbour = {
            vfs: new LinuxVfsEngine({
              workspaceId: "stress-neighbour",
              tenantId: "stress-tenant",
              sql: new NodeSqliteAdapter(db),
              blobs: this.blobs,
              now: () => this.clockMs,
              config: this.engineConfig(),
            }),
            files: new Map(),
          };
          this.neighbour.vfs.mkdir("/shared", { recursive: true });
        }
        const n = this.neighbour;
        const data = materialize(op.c);
        await call(`neighbour write ${op.path}`, () => n.vfs.writeFile(op.path, data));
        n.files.set(op.path, data);
        // The same bytes come and go in the main workspace, then it collects garbage.
        const tmp = `/xw-tmp-${op.path.replace(/\W/g, "")}`;
        const main = m.branches.get(m.defaultBranch)!;
        if (!main.get(tmp)) {
          await call(`write ${tmp}`, () => this.vfs.writeFile(tmp, data));
          await call(`rm ${tmp}`, () => this.vfs.rm(tmp));
        }
        this.tick();
        await call("gc", () => this.vfs.gc({ gracePeriodMs: 0 }));
        await this.verifyNeighbour();
        return true;
      }
      case "search": {
        const where = this.tokens.get(op.token);
        if (!where) return false;
        const [b, path] = splitWhere(where);
        const fs = fsOf(b);
        const node = fs?.get(path);
        if (!fs || node?.kind !== "file") return false;
        // Index updates for renames, forks and restores are queued; writes wait for their own.
        await this.vfs.flushSearchIndex();
        const res = await call(`search ${op.token}`, () => this.vfs.search(op.token, { branch: b, limit: 200, mode: "balanced" }));
        const hitPaths = new Set(res.hits.map((h) => h.path));
        for (const h of hitPaths) {
          if (!fs.isFile(h)) throw new Finding("mismatch", `search on ${b} for ${op.token} returned ${h}, which does not exist (stale index)`);
        }
        // The index leaves out files over maxIndexBytes and files with a NUL byte in their
        // first 4 KiB (binary), so text that a binary append or pwrite buried is not findable.
        const data = (node as { data: Uint8Array }).data;
        const maxIndexBytes = this.engineConfig().maxIndexBytes ?? DEFAULT_MCPFS_CONFIG.maxIndexBytes;
        const indexable = data.byteLength <= maxIndexBytes && !data.subarray(0, 4096).includes(0);
        if (indexable && !hitPaths.has(path)) throw new Finding("mismatch", `search on ${b} for ${op.token} missed ${path}`);
        return true;
      }
      case "expectError":
        return this.negative(op);
      case "verify":
        await this.verifyAll();
        return true;
    }
  }

  /** Whether the op stays inside the enabled features (replays and attribution rely on this). */
  private allowed(op: Op): boolean {
    const f = this.features;
    switch (op.t) {
      case "gcRace":
        return f.gcRace && (f.deepPaths || depthOf(op.path) <= 60);
      case "concurrentAppend":
        return f.concurrentAppend;
      case "corruptBlob":
        return f.corruptBlob;
      case "crossWorkspace":
        return f.crossWorkspace;
      case "forkChain":
        return f.deepForks;
      case "fork":
        return f.deepForks || this.model.forkDepth(op.from) < 100;
      case "search":
        return f.search || this.directTokens.has(op.token);
      case "mkdir":
      case "write":
        return f.deepPaths || depthOf(op.path) <= 60;
      case "copy":
        return f.deepPaths || depthOf(op.to) <= 60;
      case "rename": {
        if (f.deepPaths) return true;
        const fs = this.model.branches.get(op.b);
        let below = 0;
        for (const p of fs?.nodes.keys() ?? []) if (isUnder(p, op.from)) below = Math.max(below, depthOf(p) - depthOf(op.from));
        return depthOf(op.to) + below <= 60;
      }
      default:
        return true;
    }
  }

  /** Point tokens at wherever their text now lives, after renames, copies and restores. */
  private syncTokens(): void {
    const dec = new TextDecoder();
    const seen = new Map<string, number>();
    this.tokens.clear();
    this.directTokens.clear();
    for (const [b, fs] of this.model.branches) {
      for (const p of fs.files()) {
        const d = (fs.get(p) as { data: Uint8Array }).data;
        // Search skips binary files, like grep -I: a NUL byte in the first 4 KiB.
        if (d.subarray(0, 4096).includes(0)) continue;
        const head = dec.decode(d.subarray(0, 40));
        const m = /^(tok[0-9a-z]+x[0-9a-z]+) marker/.exec(head);
        if (!m) continue;
        this.tokens.set(m[1]!, `${b}:${p}`);
        seen.set(m[1]!, (seen.get(m[1]!) ?? 0) + 1);
      }
    }
    // A token whose text vanished and later came back (a restore, say) reached its path
    // without a direct write, so it no longer counts as directly written.
    for (const tok of [...this.writtenAt.keys()]) if (!seen.has(tok)) this.writtenAt.delete(tok);
    for (const [tok, n] of seen) if (n === 1 && this.writtenAt.get(tok) === this.tokens.get(tok)) this.directTokens.add(tok);
  }

  afterOp(op: Op): void {
    if (["rename", "copy", "rm", "fork", "forkChain", "write", "append", "pwrite", "truncate", "deleteBranch", "concurrentAppend"].includes(op.t)) {
      this.syncTokens();
    }
  }

  private async negative(op: Extract<Op, { t: "expectError" }>): Promise<boolean> {
    const fs = this.model.branches.get(op.b);
    if (!fs) return false;
    const b = op.b;
    switch (op.kind) {
      case "mkdir-exists":
        if (!fs.get(op.path)) return false;
        await this.expectError(`mkdir ${op.path} (exists)`, ["EEXIST"], () => this.vfs.mkdir(op.path, { branch: b }));
        return true;
      case "read-missing":
        if (fs.get(op.path)) return false;
        await this.expectError(`read ${op.path} (missing)`, ["ENOENT"], () => this.vfs.readFile(op.path, { branch: b }));
        return true;
      case "read-dir":
        if (!fs.isDir(op.path)) return false;
        await this.expectError(`read ${op.path} (directory)`, ["EISDIR"], () => this.vfs.readFile(op.path, { branch: b }));
        return true;
      case "write-under-file":
        if (!fs.isFile(parentOf(op.path))) return false;
        await this.expectError(`write ${op.path} (parent is a file)`, ["ENOTDIR", "ENOENT"], () => this.vfs.writeFile(op.path, "x", { branch: b }));
        return true;
      case "rmdir-nonempty":
        if (!fs.isDir(op.path) || !fs.children(op.path).length) return false;
        await this.expectError(`rmdir ${op.path} (not empty)`, ["ENOTEMPTY"], () => this.vfs.rmdir(op.path, { branch: b }));
        return true;
      case "rename-into-self": {
        if (!fs.isDir(op.path)) return false;
        const to = `${op.path}/inside-${this.counter++}`;
        await this.expectError(`mv ${op.path} ${to} (into itself)`, ["EINVAL"], () => this.vfs.rename(op.path, to, { branch: b }));
        return true;
      }
    }
  }

  private async expectError(what: string, codes: string[], fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (err) {
      if (err instanceof PosixError && codes.includes(err.code)) return;
      throw new Finding("wrong-error", `${what}: expected ${codes.join("/")}, got ${describe(err)}`);
    }
    throw new Finding("missing-error", `${what}: expected ${codes.join("/")}, but it succeeded`);
  }

  /* ---------------- checks ---------------- */

  private async checkFile(b: string, path: string): Promise<void> {
    const fs = this.model.branches.get(b)!;
    const want = (fs.get(path) as { data: Uint8Array }).data;
    let got: Uint8Array;
    try {
      got = await this.vfs.readFile(path, { branch: b });
    } catch (err) {
      throw new Finding("unexpected-error", `read ${b}:${path} threw ${describe(err)}`);
    }
    if (!sameBytes(got, want)) throw new Finding("mismatch", `${b}:${path} (depth ${depthOf(path)}): ${firstDiff(got, want)}`);
    const st = this.vfs.stat(path, { branch: b });
    if (st.size !== want.byteLength) throw new Finding("mismatch", `${b}:${path} stat size ${st.size}, expected ${want.byteLength}`);
    if (st.type !== "file") throw new Finding("mismatch", `${b}:${path} stat type ${st.type}, expected file`);
  }

  private async expectMissing(b: string, path: string): Promise<void> {
    try {
      this.vfs.stat(path, { branch: b });
    } catch (err) {
      if (err instanceof PosixError && err.code === "ENOENT") return;
      throw new Finding("wrong-error", `stat ${b}:${path} after removal: expected ENOENT, got ${describe(err)}`);
    }
    throw new Finding("mismatch", `${b}:${path} still exists after it was removed or moved`);
  }

  private async checkDir(b: string, dir: string): Promise<void> {
    const fs = this.model.branches.get(b)!;
    let listed: { name: string; type: string; path: string }[];
    try {
      listed = this.vfs.readdir(dir, { branch: b });
    } catch (err) {
      throw new Finding("unexpected-error", `readdir ${b}:${dir} threw ${describe(err)}`);
    }
    const got = listed.map((d) => `${(dir === "/" ? "" : dir) + "/" + d.name}:${d.type === "directory" || d.type === "dir" ? "dir" : d.type}`).sort();
    const want = fs.children(dir).map((p) => `${p}:${fs.get(p)!.kind}`).sort();
    if (got.join("|") !== want.join("|")) {
      const extra = got.filter((x) => !want.includes(x));
      const missing = want.filter((x) => !got.includes(x));
      throw new Finding("mismatch", `readdir ${b}:${dir}: extra [${extra.join(", ")}] missing [${missing.join(", ")}]`);
    }
  }

  private async checkTree(b: string, root: string): Promise<void> {
    const fs = this.model.branches.get(b)!;
    const node = fs.get(root);
    if (node?.kind === "file") return this.checkFile(b, root);
    await this.checkDir(b, root);
    for (const p of fs.children(root)) await this.checkTree(b, p);
  }

  /**
   * The branches a whole-workspace check reads. Fork chains add a hundred or more branches
   * at a time, and reading every one after each gc made a seed take minutes. A chain's
   * branches differ only by the one file written on its deepest branch, so each chain is
   * checked through its deepest branch, its first and every 32nd; every other branch is
   * always read.
   */
  private branchesToVerify(): string[] {
    const chains = new Map<string, number>();
    for (const b of this.model.branches.keys()) {
      const m = /^(ch\d+)\.(\d+)$/.exec(b);
      if (m) chains.set(m[1]!, Math.max(chains.get(m[1]!) ?? 0, Number(m[2])));
    }
    return [...this.model.branches.keys()].filter((b) => {
      const m = /^(ch\d+)\.(\d+)$/.exec(b);
      if (!m) return true;
      const level = Number(m[2]);
      return level === 0 || level % 32 === 0 || level === chains.get(m[1]!);
    });
  }

  async verifyAll(opts?: { cold?: boolean }): Promise<void> {
    for (const b of this.branchesToVerify()) await this.checkTree(b, "/");
    if (opts?.cold) await this.verifyCold();
    await this.verifyNeighbour();
  }

  /**
   * Read every file again through a second engine on the same database and bucket with
   * no chunk cache, so a chunk that only survives in this engine's cache cannot hide
   * a blob or manifest row that gc or corruption removed.
   */
  private coldEngine(): LinuxVfsEngine {
    return new LinuxVfsEngine({
      workspaceId: "stress",
      tenantId: "stress-tenant",
      sql: new NodeSqliteAdapter(this.db),
      blobs: this.blobs,
      now: () => this.clockMs,
      config: { ...this.engineConfig(), hotCacheMaxBytes: 0 },
    });
  }

  private async verifyCold(): Promise<void> {
    const cold = this.coldEngine();
    for (const b of this.branchesToVerify()) {
      const fs = this.model.branches.get(b)!;
      for (const p of fs.files()) {
        const want = (fs.get(p) as { data: Uint8Array }).data;
        let got: Uint8Array;
        try {
          got = await cold.readFile(p, { branch: b });
        } catch (err) {
          throw new Finding("unexpected-error", `cold read ${b}:${p} (depth ${depthOf(p)}) threw ${describe(err)}`);
        }
        if (!sameBytes(got, want)) throw new Finding("mismatch", `cold read ${b}:${p} (depth ${depthOf(p)}): ${firstDiff(got, want)}`);
      }
    }
  }

  private async verifyNeighbour(): Promise<void> {
    const n = this.neighbour;
    if (!n) return;
    for (const [p, want] of n.files) {
      let got: Uint8Array;
      try {
        got = await n.vfs.readFile(p);
      } catch (err) {
        throw new Finding("unexpected-error", `neighbour workspace read ${p} threw ${describe(err)} after gc in another workspace`);
      }
      if (!sameBytes(got, want)) throw new Finding("mismatch", `neighbour workspace ${p} after gc in another workspace: ${firstDiff(got, want)}`);
    }
  }
}

function* fileAncestors(fs: FsModel, path: string): Generator<string> {
  let p = parentOf(path);
  while (p !== "/") {
    if (fs.isFile(p)) yield p;
    p = parentOf(p);
  }
}

function splitWhere(where: string): [string, string] {
  const i = where.indexOf(":");
  return [where.slice(0, i), where.slice(i + 1)];
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

export function describe(err: unknown): string {
  if (err instanceof PosixError) return `${err.code} (${err.message})`;
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

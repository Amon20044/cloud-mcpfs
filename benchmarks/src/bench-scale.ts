/**
 * Local-only scale benchmark: how Cloud MCPFS behaves as the metadata table grows
 * toward millions of small files (the "10M entries already in the table" question).
 *
 * Runs entirely on this machine: Node built-in SQLite (file-backed, WAL) +
 * MemoryBlobStore + the real LinuxVfsEngine. No Cloudflare, no R2, no network.
 *
 * Two phases per run:
 *   1. REAL   - create N small files through the VFS engine, then measure stat/read/readdir/write.
 *   2. BULK   - seed M metadata rows directly with SQL (a simulated pre-existing workspace that
 *               already holds M entries), then measure the same engine operations on top of it.
 *               This is how we test 10M entries without spending hours writing them through POSIX.
 *
 * Usage:
 *   node --experimental-strip-types benchmarks/src/bench-scale.ts
 *   node --experimental-strip-types benchmarks/src/bench-scale.ts --sizes=10000,100000,1000000 --bulk=2000000
 *   node --experimental-strip-types benchmarks/src/bench-scale.ts --sizes=1000 --bulk=10000000 --content=0
 *
 * Results are written to benchmarks/results/scale.json (a machine-readable knowledge file).
 */

import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter } from "../../packages/core/src/index.ts";
import { formatBytes, seededBuffer, summarize, type LatencyStats } from "./stats.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/* ---------- tiny deterministic RNG so runs are reproducible ---------- */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function dbBytes(dbPath: string): { main: number; wal: number; total: number } {
  const sizeOf = (p: string) => {
    try {
      return statSync(p).size;
    } catch {
      return 0;
    }
  };
  const main = sizeOf(dbPath);
  const wal = sizeOf(`${dbPath}-wal`);
  return { main, wal, total: main + wal };
}

function checkpoint(sql: NodeSqliteAdapter): void {
  sql.exec("PRAGMA wal_checkpoint(TRUNCATE);");
}

/** Free disk between phases: the report keeps the numbers, not the database files. */
function removeDb(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
}

interface SizeReport {
  entries: number;
  contentBytes: number;
  createWallMs: number;
  createOpsPerSec: number;
  dbBytes: number;
  bytesPerEntry: number;
  ops: LatencyStats[];
  overwriteDbGrowthBytes: number;
  overwriteDbGrowthPerOp: number;
}

async function runRealPhase(entries: number, contentBytes: number, workDir: string): Promise<SizeReport> {
  const dbPath = join(workDir, `real-${entries}.db`);
  const db = new DatabaseSync(dbPath);
  const sql = new NodeSqliteAdapter(db);
  const vfs = new LinuxVfsEngine({ workspaceId: `scale-real-${entries}`, sql, blobs: new MemoryBlobStore() });

  const dirCount = Math.max(1, Math.ceil(entries / 1000));
  const pathOf = (i: number) => `/data/d-${String(Math.floor(i / 1000)).padStart(5, "0")}/f-${String(i).padStart(7, "0")}.txt`;
  const payload = (i: number) => seededBuffer(contentBytes, 1000 + i);

  vfs.mkdir("/data", { recursive: true });
  const batch = 1000;
  const createStart = performance.now();
  for (let start = 0; start < entries; start += batch) {
    const items = [] as { path: string; content: Uint8Array }[];
    for (let i = start; i < Math.min(entries, start + batch); i++) items.push({ path: pathOf(i), content: payload(i) });
    const res = await vfs.batchWrite(items, { concurrency: 8 });
    const failed = res.filter((r) => !r.ok);
    if (failed.length > 0) throw new Error(`write failed: ${failed[0]!.error}`);
  }
  const createWallMs = performance.now() - createStart;

  const rand = rng(42);
  const samples = Math.min(2000, Math.max(50, entries));
  const pick = () => Math.floor(rand() * entries);

  const ops: LatencyStats[] = [];

  const statTimes: number[] = [];
  for (let i = 0; i < samples; i++) {
    const p = pathOf(pick());
    const t0 = performance.now();
    vfs.stat(p);
    statTimes.push(performance.now() - t0);
  }
  ops.push(summarize(`stat (${entries} entries)`, statTimes));

  const readTimes: number[] = [];
  for (let i = 0; i < Math.min(500, samples); i++) {
    const p = pathOf(pick());
    const t0 = performance.now();
    await vfs.readFile(p);
    readTimes.push(performance.now() - t0);
  }
  ops.push(summarize(`readFile ${contentBytes} B (${entries} entries)`, readTimes, { bytesPerOp: contentBytes }));

  const lsDir = `/data/d-00000`;
  const lsTimes: number[] = [];
  for (let i = 0; i < 200; i++) {
    const t0 = performance.now();
    vfs.readdir(lsDir);
    lsTimes.push(performance.now() - t0);
  }
  ops.push(summarize(`readdir (dir with ${Math.min(1000, entries)} entries)`, lsTimes));

  const createTimes: number[] = [];
  for (let i = 0; i < 200; i++) {
    const p = `/data/new/f-${i}.txt`;
    const t0 = performance.now();
    await vfs.writeFile(p, "new small file", { createParents: true });
    createTimes.push(performance.now() - t0);
  }
  ops.push(summarize(`create new file (${entries} entries)`, createTimes));

  const beforeOverwrite = dbBytes(dbPath).total;
  const overwriteTimes: number[] = [];
  for (let i = 0; i < 200; i++) {
    const p = pathOf(pick());
    const t0 = performance.now();
    await vfs.writeFile(p, payload(i)); // new inode revision -> append-only version row
    overwriteTimes.push(performance.now() - t0);
  }
  ops.push(summarize(`overwrite existing file (${entries} entries)`, overwriteTimes, { bytesPerOp: contentBytes }));

  checkpoint(sql);
  const after = dbBytes(dbPath);
  const overwriteDbGrowthBytes = Math.max(0, after.total - beforeOverwrite);

  const dirs = dirCount;
  void dirs;
  return {
    entries,
    contentBytes,
    createWallMs: Number(createWallMs.toFixed(1)),
    createOpsPerSec: Number(((entries / createWallMs) * 1000).toFixed(1)),
    dbBytes: after.total,
    bytesPerEntry: Number((after.total / entries).toFixed(1)),
    ops,
    overwriteDbGrowthBytes,
    overwriteDbGrowthPerOp: Number((overwriteDbGrowthBytes / 200).toFixed(0)),
  };
}

interface BulkReport {
  seededEntries: number;
  seedWallMs: number;
  dbBytes: number;
  bytesPerEntry: number;
  ops: LatencyStats[];
  notes: string;
}

/**
 * Simulated pre-existing workspace: insert `entries` file metadata rows directly.
 * Bypasses POSIX write overhead so we can reach 10M entries quickly, exactly like a
 * production table that "already has 10 million entries".
 */
async function runBulkPhase(entries: number, workDir: string): Promise<BulkReport> {
  const dbPath = join(workDir, `bulk-${entries}.db`);
  const db = new DatabaseSync(dbPath);
  const sql = new NodeSqliteAdapter(db);
  const vfs = new LinuxVfsEngine({ workspaceId: `scale-bulk-${entries}`, sql, blobs: new MemoryBlobStore() });
  vfs.mkdir("/bulk", { recursive: true });
  const bulkRootIno = vfs.stat("/bulk").ino;

  const branch = sql.first<{ id: number; head_seq: number }>("SELECT id, head_seq FROM branches WHERE name = 'main'")!;
  const bulkDirIno = sql.first<{ value: string }>("SELECT value FROM workspace_meta WHERE key = 'next_ino'")!;
  const baseIno = Number(bulkDirIno.value);
  const dirs = Math.max(1, Math.min(1000, Math.ceil(entries / 1000)));
  const perDir = Math.ceil(entries / dirs);
  const now = Date.now();

  const insInode = db.prepare(
    `INSERT INTO inode_revs
     (branch_id, ino, seq, deleted, mode, uid, gid, size, nlink, version, content_hash, storage, inline_data, symlink_tgt, chunk_count, atime_ms, mtime_ms, ctime_ms)
     VALUES (?, ?, ?, 0, ?, 0, 0, 0, 1, 1, NULL, 'none', NULL, NULL, 0, ?, ?, ?)`,
  );
  const insDentry = db.prepare(
    "INSERT INTO dentry_revs (branch_id, parent_ino, name, seq, child_ino, deleted) VALUES (?, ?, ?, ?, ?, 0)",
  );

  const seedStart = performance.now();
  // Commit in slices so the WAL never has to hold the whole dataset on disk.
  const slice = 200_000;
  const fileBase = baseIno + dirs;

  db.exec("BEGIN IMMEDIATE");
  try {
    // /bulk directory inode already exists from mkdir; create dirs under it.
    for (let d = 0; d < dirs; d++) {
      const dirIno = baseIno + d;
      insInode.run(branch.id, dirIno, 1, 0o040755, now, now, now);
      insDentry.run(branch.id, bulkRootIno, `bulk-${d}`, 1, dirIno);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }

  for (let start = 0; start < entries; start += slice) {
    const end = Math.min(entries, start + slice);
    db.exec("BEGIN IMMEDIATE");
    try {
      for (let i = start; i < end; i++) {
        const d = i % dirs;
        const ino = fileBase + i;
        insInode.run(branch.id, ino, 1, 0o100644, now, now, now);
        insDentry.run(branch.id, baseIno + d, `f-${String(i).padStart(8, "0")}.txt`, 1, ino);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  const seedWallMs = performance.now() - seedStart;
  sql.run("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES ('next_ino', ?)", String(baseIno + dirs + entries));
  checkpoint(sql);

  const rand = rng(7);
  const pick = () => Math.floor(rand() * entries);
  const pathOf = (i: number) => `/bulk/bulk-${i % dirs}/f-${String(i).padStart(8, "0")}.txt`;
  const ops: LatencyStats[] = [];

  const statTimes: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const p = pathOf(pick());
    const t0 = performance.now();
    vfs.stat(p);
    statTimes.push(performance.now() - t0);
  }
  ops.push(summarize(`stat (${entries} seeded entries)`, statTimes));

  const lsTimes: number[] = [];
  for (let i = 0; i < 50; i++) {
    const t0 = performance.now();
    vfs.readdir(`/bulk/bulk-${i % dirs}`);
    lsTimes.push(performance.now() - t0);
  }
  ops.push(summarize(`readdir (${perDir} entries)`, lsTimes));

  const createTimes: number[] = [];
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    await vfs.writeFile(`/bulk/new-${i}.txt`, "x");
    createTimes.push(performance.now() - t0);
  }
  ops.push(summarize(`create new file (${entries} seeded entries)`, createTimes));

  const after = dbBytes(dbPath);
  return {
    seededEntries: entries,
    seedWallMs: Number(seedWallMs.toFixed(1)),
    dbBytes: after.total,
    bytesPerEntry: Number((after.total / entries).toFixed(1)),
    ops,
    notes:
      "Seeded via direct SQL inserts into inode_revs/dentry_revs with the real schema indexes. " +
      "File contents are empty, so this isolates metadata B-tree scaling. Engine operations afterwards are real.",
  };
}

async function main(): Promise<void> {
  const sizes = arg("sizes", "10000,100000,1000000")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const bulk = Number(arg("bulk", "1000000"));
  const content = Number(arg("content", "512"));
  const skipBulk = process.argv.includes("--no-bulk");
  const workDir = mkdtempSync(join(tmpdir(), "mcpfs-scale-"));

  const real: SizeReport[] = [];
  const bulkReports: BulkReport[] = [];
  try {
    for (const n of sizes) {
      process.stderr.write(`\n[real] ${n.toLocaleString()} small files (${content} B each)...\n`);
      const r = await runRealPhase(n, content, workDir);
      real.push(r);
      process.stderr.write(
        `[real] ${n.toLocaleString()} entries -> ${formatBytes(r.dbBytes)} (${r.bytesPerEntry} B/entry), ` +
          `${r.createOpsPerSec} creates/s\n`,
      );
      for (const op of r.ops) process.stderr.write(`        ${op.name}: p50 ${op.p50Ms} ms  p99 ${op.p99Ms} ms\n`);
      removeDb(join(workDir, `real-${n}.db`));
    }

    if (!skipBulk && bulk > 0) {
      process.stderr.write(`\n[bulk] seeding ${bulk.toLocaleString()} metadata entries directly...\n`);
      const b = await runBulkPhase(bulk, workDir);
      bulkReports.push(b);
      process.stderr.write(
        `[bulk] ${bulk.toLocaleString()} entries -> ${formatBytes(b.dbBytes)} (${b.bytesPerEntry} B/entry), ` +
          `seeded in ${b.seedWallMs} ms\n`,
      );
      for (const op of b.ops) process.stderr.write(`        ${op.name}: p50 ${op.p50Ms} ms  p99 ${op.p99Ms} ms\n`);
      removeDb(join(workDir, `bulk-${bulk}.db`));
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  const report = {
    suite: "scale",
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      os: `${platform()} ${release()}`,
      cpu: cpus()[0]?.model ?? "unknown",
      cores: cpus().length,
      ramGiB: Number((totalmem() / 1024 ** 3).toFixed(1)),
    },
    configuration: { sizes, bulkEntries: skipBulk ? 0 : bulk, contentBytes: content },
    real,
    bulk: bulkReports,
    knowledge: {
      metadataModel:
        "Each file costs one inode_revs row plus one dentry_revs row per version, both keyed by a (branch_id, ...) primary key. " +
        "SQLite maintains those B-tree indexes automatically; the agent never manages them.",
      lookupModel:
        "Path lookup is one indexed primary-key probe per path component (branch_id, parent_ino, name, seq <= head ORDER BY seq DESC LIMIT 1). " +
        "Cost grows with B-tree depth (O(log N)), not with N linearly.",
      smallFileModel:
        "Files <= inlineThresholdBytes (16 KiB) keep their bytes in inode_revs.inline_data, so there is no R2/S3 object per small file. " +
        "Only CAS-backed files add file_manifests rows and blob objects.",
      amplification:
        "Write amplification comes from append-only versioning (every overwrite adds a row) and from inline payloads sharing the inode B-tree. " +
        "Read amplification at scale is dominated by page-cache misses on B-tree probes, not by full table scans.",
      caveats:
        "Page cache is warm (no drop_caches without sudo), single-process, single-writer connection. " +
        "Bulk entries have empty contents. Durable Object / D1 numbers differ by transport latency, not by algorithmic complexity.",
    },
  };

  mkdirSync(join(ROOT, "results"), { recursive: true });
  const out = join(ROOT, "results", "scale.json");
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(`\nSaved -> ${out}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

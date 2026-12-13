import { mkdirSync, writeFileSync } from "node:fs";
import { cpus, platform, release, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  handleMcpRequest,
  LinuxVfsEngine,
  MemoryBlobStore,
  NodeSqliteAdapter,
  PosixError,
} from "../../packages/core/src/index.ts";
import { formatBytes, measureAsync, measureSync, seededBuffer, summarize, type LatencyStats } from "./stats.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

async function runLocalSuite() {
  console.log("=== Cloud MCPFS Suite A: Local Linux VFS + SQLite + FastCDC Benchmarks ===\n");

  const db = new DatabaseSync(":memory:");
  const sql = new NodeSqliteAdapter(db);
  const blobs = new MemoryBlobStore();
  const vfs = new LinuxVfsEngine({ workspaceId: "bench-local", sql, blobs, hotCacheMaxBytes: 16 * 1024 * 1024 });

  const results: LatencyStats[] = [];

  // ---------- 1. POSIX Metadata Operations ----------
  vfs.mkdir("/a/b/c/d/e/f", { recursive: true });
  await vfs.writeFile("/a/b/c/d/e/f/target.txt", "deep path payload");
  vfs.symlink("/a/b/c/d/e/f/target.txt", "/sym-target");

  results.push(measureSync("stat (shallow /sym-target -> symlink)", 500, () => {
    vfs.stat("/sym-target");
  }));
  results.push(measureSync("stat (6-level deep path)", 500, () => {
    vfs.stat("/a/b/c/d/e/f/target.txt");
  }));
  results.push(measureSync("mkdir (single dir)", 300, (i) => {
    if (i >= 0) vfs.mkdir(`/dirs/d-${i}`, { recursive: true });
  }, { warmup: 0 }));

  // Seed directories of 10, 100, 1000 files for readdir benchmarks
  for (const count of [10, 100, 1000]) {
    vfs.mkdir(`/ls-${count}`, { recursive: true });
    for (let i = 0; i < count; i++) {
      await vfs.writeFile(`/ls-${count}/file-${String(i).padStart(4, "0")}.txt`, `entry ${i}`);
    }
    results.push(measureSync(`readdir (${count} entries)`, count === 1000 ? 40 : 150, () => {
      vfs.readdir(`/ls-${count}`);
    }));
  }

  await vfs.writeFile("/rename-src.txt", "atomic move");
  let toggle = false;
  results.push(measureSync("rename (atomic POSIX)", 400, () => {
    if (toggle) vfs.rename("/rename-dst.txt", "/rename-src.txt");
    else vfs.rename("/rename-src.txt", "/rename-dst.txt");
    toggle = !toggle;
  }));

  // ---------- 2. Read & Write Across File Sizes (Inline SQLite vs FastCDC CAS) ----------
  const sizeCases: [string, number, number][] = [
    ["1 KiB (SQLite inline)", 1024, 200],
    ["4 KiB (SQLite inline)", 4 * 1024, 200],
    ["16 KiB (SQLite inline boundary)", 16 * 1024, 120],
    ["64 KiB (FastCDC CAS)", 64 * 1024, 80],
    ["256 KiB (FastCDC CAS)", 256 * 1024, 40],
    ["1 MiB (FastCDC CAS)", 1024 * 1024, 20],
    ["4 MiB (FastCDC CAS)", 4 * 1024 * 1024, 8],
  ];

  for (const [label, size, iters] of sizeCases) {
    const bufs = Array.from({ length: iters }, (_, i) => seededBuffer(size, 1000 + i));
    const wr = await measureAsync(`write ${label}`, iters, async (i) => {
      const b = i < 0 ? bufs[0]! : bufs[i]!;
      await vfs.writeFile(`/io/w-${size}-${Math.max(0, i)}.bin`, b, { createParents: true });
    }, { warmup: 1, bytesPerOp: size });
    results.push(wr);

    const rdHot = await measureAsync(`read-hot ${label}`, iters, async () => {
      await vfs.readFile(`/io/w-${size}-0.bin`);
    }, { warmup: 2, bytesPerOp: size });
    results.push(rdHot);
  }

  // Byte-range pread (4 KiB out of a 4 MiB chunked file)
  results.push(await measureAsync("pread 4 KiB from middle of 4 MiB CAS file", 200, async () => {
    await vfs.pread(`/io/w-${4 * 1024 * 1024}-0.bin`, 2 * 1024 * 1024 + 123, 4096);
  }, { bytesPerOp: 4096 }));

  // ---------- 3. FastCDC Mid-File Edit Deduplication ----------
  const cdcDb = new DatabaseSync(":memory:");
  const cdcBlobs = new MemoryBlobStore();
  const cdcVfs = new LinuxVfsEngine({ workspaceId: "bench-cdc", sql: new NodeSqliteAdapter(cdcDb), blobs: cdcBlobs });
  const twoMb = seededBuffer(2 * 1024 * 1024, 777);
  await cdcVfs.writeFile("/dataset.bin", twoMb);
  const bytesAfterInitial = cdcBlobs.bytesWritten;
  const putsAfterInitial = cdcBlobs.puts;

  // Insert 128 bytes in the middle of the 2 MiB file
  const patch = new TextEncoder().encode("X".repeat(128));
  const mid = 1024 * 1024;
  const modifiedTwoMb = new Uint8Array(twoMb.byteLength + patch.byteLength);
  modifiedTwoMb.set(twoMb.subarray(0, mid), 0);
  modifiedTwoMb.set(patch, mid);
  modifiedTwoMb.set(twoMb.subarray(mid), mid + patch.byteLength);

  const tEdit0 = performance.now();
  await cdcVfs.writeFile("/dataset.bin", modifiedTwoMb);
  const editMs = performance.now() - tEdit0;
  const deltaUploadedBytes = cdcBlobs.bytesWritten - bytesAfterInitial;
  const deltaPuts = cdcBlobs.puts - putsAfterInitial;
  const cdcBandwidthSavedPct = Number((((modifiedTwoMb.byteLength - deltaUploadedBytes) / modifiedTwoMb.byteLength) * 100).toFixed(2));

  const cdcSummary = {
    fileSizeBytes: modifiedTwoMb.byteLength,
    initialChunksUploaded: putsAfterInitial,
    deltaChunksUploaded: deltaPuts,
    deltaBytesUploaded: deltaUploadedBytes,
    bandwidthSavedPct: cdcBandwidthSavedPct,
    editLatencyMs: Number(editMs.toFixed(2)),
  };

  // ---------- 4. 100-Agent CoW Fork & Storage Deduplication Benchmark ----------
  const forkDb = new DatabaseSync(":memory:");
  const forkBlobs = new MemoryBlobStore();
  const forkVfs = new LinuxVfsEngine({ workspaceId: "bench-fork", sql: new NodeSqliteAdapter(forkDb), blobs: forkBlobs });

  // Seed 20 x 512 KiB = 10 MiB shared workspace on `main`
  const sharedCount = 20;
  const fileSize = 512 * 1024;
  for (let i = 0; i < sharedCount; i++) {
    await forkVfs.writeFile(`/workspace/shard-${String(i).padStart(2, "0")}.bin`, seededBuffer(fileSize, 500 + i), { createParents: true });
  }
  const basePhysicalBytes = forkBlobs.totalBytes();

  // Fork 100 agents and have each agent mutate 2 of the 20 files (10% unique content per agent -> 90% shared)
  const forkLatencies: number[] = [];
  const mutLatencies: number[] = [];
  const forkWallStart = performance.now();
  for (let a = 0; a < 100; a++) {
    const branch = `agent-${String(a).padStart(3, "0")}`;
    const tf0 = performance.now();
    forkVfs.fork("main", branch);
    forkLatencies.push(performance.now() - tf0);

    const tm0 = performance.now();
    await forkVfs.writeFile(`/workspace/shard-00.bin`, seededBuffer(fileSize, 9000 + a), { branch });
    await forkVfs.writeFile(`/workspace/shard-01.bin`, seededBuffer(fileSize, 19000 + a), { branch });
    mutLatencies.push(performance.now() - tm0);
  }
  const forkWallMs = performance.now() - forkWallStart;
  const forkStatFs = forkVfs.statfs("main");

  results.push(summarize("O(1) CoW fork (10 MiB workspace x 100 agents)", forkLatencies));
  const cowSummary = {
    agentCount: 100,
    totalBranches: forkStatFs.branches,
    workspaceSizePerAgentBytes: sharedCount * fileSize,
    naiveStorageBytes: forkStatFs.totalLogicalAllBranches,
    actualPhysicalCasBytes: forkStatFs.physicalCasBytes,
    baseWorkspaceBytes: basePhysicalBytes,
    storageSavedBytes: forkStatFs.dedupSavingsBytes,
    storageSavedPct: forkStatFs.dedupSavingsPct,
    forkP50Ms: summarize("fork", forkLatencies).p50Ms,
    forkP99Ms: summarize("fork", forkLatencies).p99Ms,
    totalForkAndMutateMs: Number(forkWallMs.toFixed(1)),
  };

  // ---------- 5. Snapshot, Rollback & 3-Way Merge ----------
  const snapStats = measureSync("O(1) snapshot", 200, (i) => {
    if (i >= 0) forkVfs.snapshot(`snap-${i}`, { branch: "main" });
  }, { warmup: 0 });
  results.push(snapStats);

  forkVfs.fork("main", "merge-src");
  await forkVfs.writeFile("/workspace/new-agent-output.md", "# Report\nAll checks green.\n", { branch: "merge-src" });
  const tMerge0 = performance.now();
  const mergeRes = await forkVfs.merge("merge-src", "main");
  const mergeMs = Number((performance.now() - tMerge0).toFixed(2));

  // Rollback benchmark
  forkVfs.snapshot("pre-disaster", { branch: "main" });
  for (let i = 0; i < 10; i++) {
    await forkVfs.writeFile(`/workspace/corrupted-${i}.txt`, "bad agent edit", { branch: "main" });
  }
  const tRestore0 = performance.now();
  forkVfs.restore("pre-disaster");
  const restoreMs = Number((performance.now() - tRestore0).toFixed(2));

  // ---------- 6. Multi-Agent Concurrency + Optimistic Locking ----------
  const concDb = new DatabaseSync(":memory:");
  const concVfs = new LinuxVfsEngine({ workspaceId: "bench-conc", sql: new NodeSqliteAdapter(concDb), blobs: new MemoryBlobStore() });
  await concVfs.writeFile("/counter.txt", "0");
  let conflicts = 0;
  const concStart = performance.now();
  await Promise.all(
    Array.from({ length: 50 }, async (_, idx) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const st = concVfs.stat("/counter.txt");
        const val = Number(await concVfs.readText("/counter.txt"));
        try {
          await concVfs.writeFile("/counter.txt", String(val + 1), {
            expectedVersion: st.version,
            actor: { agent: `worker-${idx}` },
          });
          return;
        } catch (e) {
          if (e instanceof PosixError && e.code === "EAGAIN") {
            conflicts++;
            continue;
          }
          throw e;
        }
      }
      throw new Error("Exceeded retry budget");
    }),
  );
  const concWallMs = Number((performance.now() - concStart).toFixed(2));
  const finalCounter = Number(await concVfs.readText("/counter.txt"));

  // ---------- 7. Search (find / grep) & MCP JSON-RPC Overhead ----------
  const searchDb = new DatabaseSync(":memory:");
  const searchVfs = new LinuxVfsEngine({ workspaceId: "bench-search", sql: new NodeSqliteAdapter(searchDb), blobs: new MemoryBlobStore() });
  for (let i = 0; i < 200; i++) {
    await searchVfs.writeFile(
      `/src/mod-${Math.floor(i / 20)}/file-${i}.ts`,
      `export const id = ${i};\nexport function handle_${i}() { return "${i % 10 === 0 ? "TARGET_TOKEN_MCPFS" : "normal"}"; }\n`,
      { createParents: true },
    );
  }
  results.push(measureSync("find **/*.ts (200 files)", 50, () => {
    searchVfs.find("/src", { pattern: "**/*.ts", type: "file" });
  }));
  results.push(await measureAsync("grep regex across 200 files", 30, async () => {
    await searchVfs.grep("TARGET_TOKEN_MCPFS", { rootPath: "/src" });
  }));
  results.push(await measureAsync("MCP JSON-RPC tools/call (fs_read)", 300, async () => {
    await handleMcpRequest(searchVfs, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "fs_read", arguments: { path: "/src/mod-0/file-0.ts" } },
    });
  }));

  const report = {
    suite: "local",
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      os: `${platform()} ${release()}`,
      cpu: cpus()[0]?.model ?? "unknown",
      cores: cpus().length,
      ramGiB: Number((totalmem() / (1024 ** 3)).toFixed(1)),
    },
    operations: results,
    fastCdcMidFileEdit: cdcSummary,
    cow100Agents: cowSummary,
    mergeAndRestore: {
      mergeApplied: mergeRes.applied,
      mergeMs,
      restore10FilesMs: restoreMs,
    },
    concurrency50Agents: {
      agents: 50,
      expectedFinalCounter: 50,
      actualFinalCounter: finalCounter,
      lostUpdates: 50 - finalCounter,
      optimisticRetries: conflicts,
      wallMs: concWallMs,
    },
  };

  mkdirSync(join(ROOT, "results"), { recursive: true });
  const outPath = join(ROOT, "results/local.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");

  console.table(
    results.map((r) => ({
      Operation: r.name,
      p50_ms: r.p50Ms,
      p95_ms: r.p95Ms,
      p99_ms: r.p99Ms,
      "ops/s": r.opsPerSec,
      "MB/s": r.mbPerSec ?? "-",
    })),
  );
  console.log("\nFastCDC Mid-File Edit (2 MiB + 128 B insert):", cdcSummary);
  console.log("100-Agent CoW Fork Deduplication:", {
    ...cowSummary,
    naive: formatBytes(cowSummary.naiveStorageBytes),
    physical: formatBytes(cowSummary.actualPhysicalCasBytes),
    saved: `${formatBytes(cowSummary.storageSavedBytes)} (${cowSummary.storageSavedPct}%)`,
  });
  console.log("Concurrency (50 agents CAS increment):", report.concurrency50Agents);
  console.log(`\nSaved -> ${outPath}`);
}

runLocalSuite().catch((e) => {
  console.error(e);
  process.exit(1);
});

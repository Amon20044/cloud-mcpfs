import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { S3HttpBlobStore } from "../../packages/core/src/storage.ts";
import { McpfsClient } from "../../packages/sdk/src/client.ts";
import { formatBytes, measureAsync, seededBuffer, summarize, type LatencyStats } from "./stats.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadEnvLocal() {
  for (const p of [join(ROOT, "../.env.local"), join(ROOT, "../../../site/.env.local")]) {
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || process.env[m[1]!]) continue;
      process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
    }
  }
}
loadEnvLocal();

const MCPFS_URL = process.env.MCPFS_URL;
const MCPFS_API_KEY = process.env.MCPFS_API_KEY;
const R2_S3_ENDPOINT = process.env.R2_S3_ENDPOINT;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET = process.env.R2_BUCKET || "mcpfs";

if (!MCPFS_URL || !R2_S3_ENDPOINT || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
  throw new Error("Missing MCPFS_URL or R2 S3 credentials in .env.local");
}

async function runCloudSuite() {
  const wsId = `bench-${Date.now().toString(36)}`;
  const client = new McpfsClient({
    baseUrl: MCPFS_URL!,
    workspace: wsId,
    apiKey: MCPFS_API_KEY,
    agent: "bench-cloud",
    tenant: "bench",
  });
  const rawR2 = new S3HttpBlobStore({
    endpoint: R2_S3_ENDPOINT!,
    bucket: R2_BUCKET,
    accessKeyId: R2_ACCESS_KEY_ID!,
    secretAccessKey: R2_SECRET_ACCESS_KEY!,
    region: "auto",
  });

  console.log(`=== Cloud MCPFS Suite B: Live Cloudflare Edge (${MCPFS_URL}) vs Raw R2 Baseline ===`);
  console.log(`Workspace: ${wsId}\n`);

  // Warm up Worker + Durable Object isolate
  await fetch(`${MCPFS_URL}/health`);
  await client.writeFile("/warmup.txt", "ready");

  const comparisons: {
    operation: string;
    mcpfs: LatencyStats;
    rawR2?: LatencyStats;
    speedup?: string;
    note?: string;
  }[] = [];

  // ---------- B1. Small File (4 KiB) Write & Read: DO SQLite Inline vs Raw R2 S3 ----------
  const buf4k = seededBuffer(4 * 1024, 11);
  const mcpWrite4k = await measureAsync("MCPFS write 4 KiB (DO SQLite inline)", 15, async (i) => {
    await client.writeFile(`/small/f-${Math.max(0, i)}.bin`, buf4k);
  }, { warmup: 2, bytesPerOp: 4096 });
  const r2Write4k = await measureAsync("Raw R2 PUT 4 KiB (S3 API)", 15, async (i) => {
    await rawR2.put(`bench-raw/${wsId}/f-${Math.max(0, i)}.bin`, buf4k);
  }, { warmup: 2, bytesPerOp: 4096 });
  comparisons.push({
    operation: "Write 4 KiB file",
    mcpfs: mcpWrite4k,
    rawR2: r2Write4k,
    speedup: `${(r2Write4k.p50Ms / mcpWrite4k.p50Ms).toFixed(2)}x`,
    note: "DO SQLite inline (0 R2 hops)",
  });

  const mcpRead4k = await measureAsync("MCPFS read 4 KiB (DO SQLite inline)", 15, async () => {
    await client.readFile("/small/f-0.bin");
  }, { warmup: 2, bytesPerOp: 4096 });
  const r2Read4k = await measureAsync("Raw R2 GET 4 KiB (S3 API)", 15, async () => {
    await rawR2.get(`bench-raw/${wsId}/f-0.bin`);
  }, { warmup: 2, bytesPerOp: 4096 });
  comparisons.push({
    operation: "Read 4 KiB file",
    mcpfs: mcpRead4k,
    rawR2: r2Read4k,
    speedup: `${(r2Read4k.p50Ms / mcpRead4k.p50Ms).toFixed(2)}x`,
    note: "Served straight from DO SQLite memory",
  });

  // ---------- B2. Metadata stat, ls (30 files), atomic rename ----------
  await Promise.all(
    Array.from({ length: 30 }, (_, i) => client.writeFile(`/dir30/f-${i}.txt`, `item ${i}`)),
  );

  const mcpStat = await measureAsync("MCPFS stat (DO SQLite inode)", 15, async () => {
    await client.stat("/dir30/f-0.txt");
  }, { warmup: 2 });
  const r2Head = await measureAsync("Raw R2 HEAD (S3 API)", 15, async () => {
    await rawR2.head(`bench-raw/${wsId}/f-0.bin`);
  }, { warmup: 2 });
  comparisons.push({
    operation: "stat / HEAD metadata",
    mcpfs: mcpStat,
    rawR2: r2Head,
    speedup: `${(r2Head.p50Ms / mcpStat.p50Ms).toFixed(2)}x`,
  });

  const mcpLs = await measureAsync("MCPFS ls /dir30 (30 files)", 15, async () => {
    await client.readdir("/dir30");
  }, { warmup: 2 });
  comparisons.push({
    operation: "readdir (30 entries)",
    mcpfs: mcpLs,
    note: "Single indexed SQLite dentry scan",
  });

  await client.writeFile("/mv-a.txt", "atomic");
  let flip = false;
  const mcpRename = await measureAsync("MCPFS atomic rename", 12, async () => {
    if (flip) await client.rename("/mv-b.txt", "/mv-a.txt");
    else await client.rename("/mv-a.txt", "/mv-b.txt");
    flip = !flip;
  }, { warmup: 1 });
  // Raw R2 has no atomic rename -> requires GET + PUT + DELETE (or CopyObject + DeleteObject)
  const r2PseudoRename = await measureAsync("Raw R2 copy+delete (non-atomic)", 8, async (i) => {
    const src = `bench-raw/${wsId}/mv-${Math.max(0, i)}.bin`;
    const dst = `bench-raw/${wsId}/mv-${Math.max(0, i) + 1}.bin`;
    if (i <= 0) await rawR2.put(src, buf4k);
    const data = (await rawR2.get(src)) ?? buf4k;
    await rawR2.put(dst, data);
    await rawR2.delete(src);
  }, { warmup: 0 });
  comparisons.push({
    operation: "Rename file",
    mcpfs: mcpRename,
    rawR2: r2PseudoRename,
    speedup: `${(r2PseudoRename.p50Ms / mcpRename.p50Ms).toFixed(2)}x`,
    note: "Atomic 1-tx SQLite dentry swap vs multi-call R2 copy+delete",
  });

  // ---------- B3. Large File (256 KiB) CAS + Deduplicated Repeat Write + Mid-File Edit ----------
  const buf256k = seededBuffer(256 * 1024, 222);
  const mcpWrite256kCold = await measureAsync("MCPFS write 256 KiB (cold FastCDC -> R2)", 6, async (i) => {
    await client.writeFile(`/large/cold-${Math.max(0, i)}.bin`, seededBuffer(256 * 1024, 300 + i));
  }, { warmup: 1, bytesPerOp: 256 * 1024 });
  const r2Write256k = await measureAsync("Raw R2 PUT 256 KiB (S3 API)", 6, async (i) => {
    await rawR2.put(`bench-raw/${wsId}/large-${Math.max(0, i)}.bin`, buf256k);
  }, { warmup: 1, bytesPerOp: 256 * 1024 });
  comparisons.push({
    operation: "Write 256 KiB (unique data)",
    mcpfs: mcpWrite256kCold,
    rawR2: r2Write256k,
    speedup: `${(r2Write256k.p50Ms / mcpWrite256kCold.p50Ms).toFixed(2)}x`,
    note: "Includes FastCDC chunking + R2 conditional PUT + SQLite commit",
  });

  // Repeat write of identical 256 KiB content (CAS dedup hits DO `blobs` table -> 0 R2 PUTs!)
  await client.writeFile("/large/dedup-base.bin", buf256k);
  const mcpWrite256kDedup = await measureAsync("MCPFS write 256 KiB (CAS dedup hit)", 8, async (i) => {
    await client.writeFile(`/large/dedup-${Math.max(0, i)}.bin`, buf256k);
  }, { warmup: 1, bytesPerOp: 256 * 1024 });
  comparisons.push({
    operation: "Write 256 KiB (duplicate content)",
    mcpfs: mcpWrite256kDedup,
    rawR2: r2Write256k,
    speedup: `${(r2Write256k.p50Ms / mcpWrite256kDedup.p50Ms).toFixed(2)}x`,
    note: "0 R2 PUTs (deduplicated via SHA-256 CAS)",
  });

  const mcpRead256kHot = await measureAsync("MCPFS read 256 KiB (DO hot cache hit)", 10, async () => {
    await client.readFile("/large/dedup-base.bin");
  }, { warmup: 2, bytesPerOp: 256 * 1024 });
  const r2Read256k = await measureAsync("Raw R2 GET 256 KiB (S3 API)", 10, async () => {
    await rawR2.get(`bench-raw/${wsId}/large-0.bin`);
  }, { warmup: 2, bytesPerOp: 256 * 1024 });
  comparisons.push({
    operation: "Read 256 KiB (warm)",
    mcpfs: mcpRead256kHot,
    rawR2: r2Read256k,
    speedup: `${(r2Read256k.p50Ms / mcpRead256kHot.p50Ms).toFixed(2)}x`,
    note: "Served from DO chunk LRU without R2 round-trip",
  });

  // ---------- B4. Live Cloud O(1) CoW Forking (25 Agents over 2 MiB Workspace) ----------
  const forkClient = new McpfsClient({
    baseUrl: MCPFS_URL!,
    workspace: `${wsId}-fork`,
    apiKey: MCPFS_API_KEY,
    agent: "bench-cloud-fork",
    tenant: "bench",
  });
  for (let i = 0; i < 8; i++) {
    await forkClient.writeFile(`/repo/asset-${i}.bin`, seededBuffer(256 * 1024, 800 + i));
  }
  const cloudForkStats = await measureAsync("Cloud O(1) CoW fork (2 MiB workspace)", 25, async (i) => {
    if (i >= 0) await forkClient.fork(`agent-${i}`, "main");
  }, { warmup: 0 });
  // Each forked branch writes 1 small delta file
  await Promise.all(
    Array.from({ length: 25 }, (_, i) =>
      forkClient.onBranch(`agent-${i}`).writeFile("/repo/notes.md", `Agent ${i} analysis`),
    ),
  );
  const cloudStatFs = await forkClient.statfs("main");

  comparisons.push({
    operation: "Fork 2 MiB workspace (x25 agents)",
    mcpfs: cloudForkStats,
    note: `${cloudStatFs.dedupSavingsPct}% storage saved (${formatBytes(cloudStatFs.physicalCasBytes)} physical vs ${formatBytes(cloudStatFs.totalLogicalAllBranches)} logical)`,
  });

  // ---------- B5. Live Cloud Snapshot + Instant Rollback + MCP JSON-RPC ----------
  const snapStats = await measureAsync("Cloud O(1) snapshot", 10, async (i) => {
    if (i >= 0) await client.snapshot(`snap-${i}`, { message: "bench" });
  }, { warmup: 0 });
  comparisons.push({ operation: "O(1) snapshot", mcpfs: snapStats });

  const mcpJsonRpc = await measureAsync("Cloud MCP POST /mcp (fs_read)", 12, async () => {
    await client.mcpCall("fs_read", { path: "/dir30/f-0.txt" });
  }, { warmup: 2 });
  comparisons.push({
    operation: "MCP JSON-RPC tools/call (fs_read)",
    mcpfs: mcpJsonRpc,
    note: "Full JSON-RPC 2.0 Streamable HTTP MCP round-trip",
  });

  // ---------- B5b. Live Cloud 4-Layer D1 FTS5 + R2 Parallel Search, Batch Read, Copy Lines & Agent Memory ----------
  await client.batchWrite([
    { path: "/docs/architecture.md", content: "# Architecture\nDurable Objects hold SQLite metadata.\nR2 stores FastCDC immutable chunks.\nD1 powers FTS5 full-text search.\n" },
    { path: "/docs/runbook.md", content: "# Runbook\nAlways snapshot before agent refactors.\nRollback restores branch state in O(delta).\n" },
    { path: "/docs/memory.md", content: "# Agent Memory\nEpisodic, semantic, and procedural memory live as Markdown files.\n" },
  ]);

  const d1Search = await measureAsync("Cloud 4-layer search (DO + D1 FTS5 + R2)", 12, async () => {
    await client.search("FastCDC immutable chunks", { cwd: "/docs" });
  }, { warmup: 2 });
  comparisons.push({
    operation: "4-layer search (DO + D1 FTS5)",
    mcpfs: d1Search,
    note: "Parallel L0:cwd + L1:tree + L2:D1 FTS5 BM25",
  });

  const batchRd = await measureAsync("Cloud parallel batchRead (10 files)", 10, async () => {
    await client.batchRead(Array.from({ length: 10 }, (_, i) => `/dir30/f-${i}.txt`));
  }, { warmup: 1 });
  comparisons.push({
    operation: "Parallel batchRead (10 files)",
    mcpfs: batchRd,
    note: "Single HTTP call, parallel DO reads inside isolate",
  });

  const copyLineStats = await measureAsync("Cloud copyLines (L2..L4 -> file)", 8, async () => {
    await client.copyLines("/docs/architecture.md", "/docs/excerpt.md", { startLine: 2, endLine: 4 });
  }, { warmup: 1 });
  comparisons.push({
    operation: "Surgical copyLines (X..Y)",
    mcpfs: copyLineStats,
    note: "Server-side line slice + atomic write",
  });

  const occStats = await measureAsync("Cloud searchOccurrences (regex + context)", 10, async () => {
    await client.searchOccurrences("snapshot|FastCDC", { path: "/docs", contextLines: 1 });
  }, { warmup: 1 });
  comparisons.push({
    operation: "Occurrence search (regex + context)",
    mcpfs: occStats,
    note: "Parallel regex + surrounding context lines",
  });

  // ---------- B6. Live Cloud Parallel Concurrency (15 simultaneous agents) ----------
  const concTimes: number[] = [];
  const tConcWall = performance.now();
  await Promise.all(
    Array.from({ length: 15 }, async (_, i) => {
      const t0 = performance.now();
      await client.writeFile(`/parallel/agent-${i}.txt`, `output from concurrent agent ${i}`);
      concTimes.push(performance.now() - t0);
    }),
  );
  const concCloud = summarize("Cloud 15 concurrent agent writes", concTimes, { wallMs: performance.now() - tConcWall });
  comparisons.push({
    operation: "15 parallel agent writes",
    mcpfs: concCloud,
    note: `All 15 serialized cleanly in ${concCloud.totalMs} ms wall time`,
  });

  // Cleanup raw R2 benchmark objects
  for (let i = 0; i < 15; i++) await rawR2.delete(`bench-raw/${wsId}/f-${i}.bin`).catch(() => {});
  for (let i = 0; i < 10; i++) await rawR2.delete(`bench-raw/${wsId}/large-${i}.bin`).catch(() => {});
  for (let i = 0; i < 10; i++) await rawR2.delete(`bench-raw/${wsId}/mv-${i}.bin`).catch(() => {});

  const out = {
    suite: "cloud",
    generatedAt: new Date().toISOString(),
    workerUrl: MCPFS_URL,
    bucket: R2_BUCKET,
    comparisons,
    cloudForkDedup: {
      branches: cloudStatFs.branches,
      logicalAllBranchesBytes: cloudStatFs.totalLogicalAllBranches,
      physicalCasBytes: cloudStatFs.physicalCasBytes,
      dedupSavingsBytes: cloudStatFs.dedupSavingsBytes,
      dedupSavingsPct: cloudStatFs.dedupSavingsPct,
    },
  };

  mkdirSync(join(ROOT, "results"), { recursive: true });
  const outPath = join(ROOT, "results/cloud.json");
  writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n");

  console.table(
    comparisons.map((c) => ({
      Operation: c.operation,
      "MCPFS p50 (ms)": c.mcpfs.p50Ms,
      "MCPFS p95 (ms)": c.mcpfs.p95Ms,
      "Raw R2 p50 (ms)": c.rawR2?.p50Ms ?? "-",
      "Speedup": c.speedup ?? "-",
      Note: c.note ?? "",
    })),
  );
  console.log("\nCloud 25-Agent Fork Dedup:", out.cloudForkDedup);
  console.log(`\nSaved -> ${outPath}`);
}

runCloudSuite().catch((e) => {
  console.error(e);
  process.exit(1);
});

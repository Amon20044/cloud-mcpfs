# Cloud MCPFS Benchmarks

Generated: 2026-12-14T12:43:43.878Z

All measurements below were captured directly from real runs (zero simulated or synthetic numbers). Reproduce locally with `pnpm bench:local` and against your own Cloudflare Worker + R2 bucket with `pnpm bench:cloud` (optional). The scale benchmark (`pnpm bench:scale`) is fully local.

## 1. Environment

- **Local machine:** Apple M5 (10 cores, 16 GiB RAM, darwin 27.0.0, Node v24.22.2)
- **Live Cloudflare Edge:** Cloudflare Workers + SQLite Durable Objects (`McpfsWorkspace`) + Cloudflare R2 bucket `mcpfs`

## 2. Reference run: optional Cloudflare Worker template vs Direct Raw R2 S3

Captured once on 2026-12-13 against a Worker deployed from `packages/worker` (that hosted instance has since been removed; the project is self-hosted, so these numbers are a reference for people who deploy the optional template, and are not a hosted-service claim). Measured end-to-end over HTTPS from client to Cloudflare's edge network, comparing Cloud MCPFS (Durable Object SQLite + FastCDC R2 CAS) against direct AWS SigV4 requests to the exact same Cloudflare R2 bucket.

| Operation | MCPFS p50 (ms) | MCPFS p95 (ms) | Raw R2 p50 (ms) | Speedup | Why |
| --- | ---: | ---: | ---: | ---: | --- |
| Write 4 KiB file | 94.949 | 107.794 | 566.245 | 5.96x | DO SQLite inline (0 R2 hops) |
| Read 4 KiB file | 97.34 | 133.922 | 228.403 | 2.35x | Served straight from DO SQLite memory |
| stat / HEAD metadata | 85.565 | 113.019 | 302.203 | 3.53x |  |
| readdir (30 entries) | 86.663 | 109.984 | n/a | - | Single indexed SQLite dentry scan |
| Rename file | 88.204 | 143.922 | 1164.068 | 13.20x | Atomic 1-tx SQLite dentry swap vs multi-call R2 copy+delete |
| Write 256 KiB (unique data) | 580.134 | 634.626 | 562.843 | 0.97x | Includes FastCDC chunking + R2 conditional PUT + SQLite commit |
| Write 256 KiB (duplicate content) | 209.775 | 317.517 | 562.843 | 2.68x | 0 R2 PUTs (deduplicated via SHA-256 CAS) |
| Read 256 KiB (warm) | 209.341 | 241.601 | 270.812 | 1.29x | Served from DO chunk LRU without R2 round-trip |
| Fork 2 MiB workspace (x25 agents) | 83.427 | 141.523 | n/a | - | 96.15% storage saved (2.00 MiB physical vs 52.00 MiB logical) |
| O(1) snapshot | 84.297 | 97.347 | n/a | - |  |
| MCP JSON-RPC tools/call (fs_read) | 80.434 | 138.048 | n/a | - | Full JSON-RPC 2.0 Streamable HTTP MCP round-trip |
| 4-layer search (DO + D1 FTS5) | 109.286 | 116.409 | n/a | - | Parallel L0:cwd + L1:tree + L2:D1 FTS5 BM25 |
| Parallel batchRead (10 files) | 84.571 | 90.083 | n/a | - | Single HTTP call, parallel DO reads inside isolate |
| Surgical copyLines (X..Y) | 95.436 | 102.625 | n/a | - | Server-side line slice + atomic write |
| Occurrence search (regex + context) | 81.103 | 90.004 | n/a | - | Parallel regex + surrounding context lines |
| 15 parallel agent writes | 204.259 | 543.206 | n/a | - | All 15 serialized cleanly in 543.994 ms wall time |

- **Live 25-agent fork deduplication:** 26 live branches holding 52.00 MiB logical data backed by only **2.00 MiB** physical R2 blobs (**96.15% storage saved**).

## 3. Local Linux VFS Kernel & FastCDC Benchmarks (`@mcpfs/core` + SQLite)

| Operation | Samples | p50 (ms) | p95 (ms) | p99 (ms) | Throughput (ops/s) | Bandwidth (MB/s) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| stat (shallow /sym-target -> symlink) | 500 | 0.133 | 0.177 | 1.323 | 6,446.7 | - |
| stat (6-level deep path) | 500 | 0.108 | 0.118 | 0.168 | 8,237.4 | - |
| mkdir (single dir) | 300 | 0.077 | 0.119 | 0.244 | 10,151 | - |
| readdir (10 entries) | 150 | 0.149 | 0.229 | 0.881 | 5,711.7 | - |
| readdir (100 entries) | 150 | 1.021 | 1.553 | 1.702 | 889.5 | - |
| readdir (1000 entries) | 40 | 11.501 | 14.418 | 15.102 | 84.5 | - |
| rename (atomic POSIX) | 400 | 0.086 | 0.115 | 0.235 | 9,887 | - |
| write 1 KiB (SQLite inline) | 200 | 0.118 | 0.175 | 0.338 | 6,567.6 | 6.41 |
| read-hot 1 KiB (SQLite inline) | 200 | 0.044 | 0.061 | 0.105 | 20,800.3 | 20.31 |
| write 4 KiB (SQLite inline) | 200 | 0.117 | 0.177 | 0.429 | 6,510.6 | 25.43 |
| read-hot 4 KiB (SQLite inline) | 200 | 0.049 | 0.055 | 0.078 | 19,682.6 | 76.89 |
| write 16 KiB (SQLite inline boundary) | 120 | 0.129 | 0.187 | 0.223 | 6,215.1 | 97.11 |
| read-hot 16 KiB (SQLite inline boundary) | 120 | 0.045 | 0.051 | 0.063 | 21,632.3 | 338.01 |
| write 64 KiB (FastCDC CAS) | 80 | 0.21 | 0.827 | 1.935 | 2,920.6 | 182.54 |
| read-hot 64 KiB (FastCDC CAS) | 80 | 0.055 | 0.07 | 0.093 | 17,426.3 | 1089.15 |
| write 256 KiB (FastCDC CAS) | 40 | 0.45 | 1.645 | 1.872 | 1,684.2 | 421.06 |
| read-hot 256 KiB (FastCDC CAS) | 40 | 0.076 | 0.111 | 0.16 | 12,334.7 | 3083.68 |
| write 1 MiB (FastCDC CAS) | 20 | 1.234 | 1.47 | 2.264 | 769.8 | 769.83 |
| read-hot 1 MiB (FastCDC CAS) | 20 | 0.127 | 0.16 | 0.176 | 8,181.1 | 8181.08 |
| write 4 MiB (FastCDC CAS) | 8 | 4.241 | 5.433 | 5.433 | 230.9 | 923.42 |
| read-hot 4 MiB (FastCDC CAS) | 8 | 0.435 | 0.533 | 0.533 | 2,263.6 | 9054.36 |
| pread 4 KiB from middle of 4 MiB CAS file | 200 | 0.07 | 0.079 | 0.131 | 11,398.5 | 44.53 |
| O(1) CoW fork (10 MiB workspace x 100 agents) | 100 | 0.026 | 0.041 | 0.13 | 33,388 | - |
| O(1) snapshot | 200 | 0.014 | 0.021 | 0.028 | 61,478.6 | - |
| find **/*.ts (200 files) | 50 | 2.554 | 4.576 | 5.264 | 339.7 | - |
| grep regex across 200 files | 30 | 15.892 | 22.223 | 22.944 | 62.1 | - |
| MCP JSON-RPC tools/call (fs_read) | 300 | 0.056 | 0.073 | 0.088 | 17,152.2 | - |

## 4. Copy-on-Write Scaling, FastCDC Delta Efficiency & Concurrency Correctness

| Metric | Measured Result |
| --- | --- |
| **100-agent CoW fork (10 MiB workspace, 10% unique writes/agent)** | Fork p50 **0.026 ms**, p99 **0.13 ms**; **109.33 MiB** physical vs **1010.00 MiB** naive (**89.18% saved**) |
| **FastCDC mid-file edit (insert 128 B in 2 MiB file)** | Uploaded **1** changed chunk(s) (140.4 KiB) out of 2.00 MiB (**93.14% upload bandwidth saved**) in 1.86 ms |
| **3-way merge & instant snapshot rollback** | Merge applied 1 change(s) in **1.51 ms**; rollback after 10 mutations in **0.14 ms** |
| **50 concurrent agents (optimistic CAS increment)** | Final counter **50/50** (**0 lost updates**, 1225 CAS retries in 186.2 ms) |


## 5. Scale: 10K to 10M entries, mostly small files (local, SQLite)

Runs entirely on this machine (Apple M5, Node v24.22.2, built-in SQLite in WAL mode, warm page cache, single writer, 512 B files). Reproduce with `pnpm bench:scale`; raw results in `benchmarks/results/scale.json`.

| Entries | stat p50 / p99 (ms) | read 512 B p50 (ms) | create p50 / p99 (ms) | readdir, 1,000-entry dir p50 / p99 (ms) | Bytes per entry |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 | 0.067 / 0.104 | 0.063 | 0.182 / 1.23 | 11.7 / 19.6 | 1103 B |
| 100,000 | 0.076 / 0.534 | 0.077 | 0.199 / 2.22 | 12.5 / 31.9 | 1106 B |
| 1,000,000 | 0.689 / 3.11 | 0.480 | 0.322 / 3.49 | 18.9 / 51.4 | 1112 B |
| 10,000,000 (metadata only) | 0.479 / 1.51 | n/a | 0.979 / 11.5 | 10,000-entry dir: 849 / 5306 | 184 B (empty files) |

**Reading the results honestly:**
- Path lookups scale well: one indexed B-tree probe per path component. stat stays under 1 ms at 1M and 10M entries, but it is not flat (about 10x from 100K to 1M entries as the index outgrows the page cache).
- Directory listing is the weak spot and grows with directory size, not table size: about 12 to 19 ms per 1,000 entries and 849 ms for a 10,000-entry directory. The planned fix is one query per directory plus a prepared-statement cache; the cause is not yet confirmed by experiment.
- About 1.1 KB per 512 B file at 1M entries (inode and dentry revisions plus indexes). The 10M row seeds metadata only, so its bytes per entry exclude content.
- The overwrite database-growth counter reads 0 bytes, which is not trustworthy for append-only versioning (it likely reads file size before SQLite extends the file). Write-amplification claims are withheld until that measurement is fixed.
- Caveats: warm cache, single writer, one machine. Totals will differ on other hardware and on workloads with deep directories or many versions per file.
## Node SQLite statement-cache comparison (2026-12-14)

Three sequential before/after trials compare unchanged main `2b8934c` with
`NodeSqliteAdapter`'s default 512-statement LRU on an Apple M1 Pro (10 cores,
16 GiB RAM), macOS 27.2.0, Node 24.22.0. This is local SQLite/MemoryBlobStore
work, not an edge or Linux-host measurement. Commands:

```bash
pnpm bench:local
pnpm bench:scale --sizes=10000 --bulk=100000 --content=512
```

Each cell below is the median of three per-run p50 values, in milliseconds.
The scale run creates 10,000 real 512-byte files and separately seeds 100,000
metadata entries; larger scales were not rerun.

| Operation | Before | Cached | Before / cached |
| --- | ---: | ---: | ---: |
| local: stat (6-level deep path) | 0.185 | 0.043 | 4.30x |
| local: readdir (1000 entries) | 20.700 | 7.287 | 2.84x |
| local: write 4 KiB (SQLite inline) | 0.220 | 0.085 | 2.59x |
| local: write 4 MiB (FastCDC CAS) | 7.217 | 8.397 | 0.86x |
| scale: stat (10000 entries) | 0.123 | 0.038 | 3.24x |
| scale: overwrite existing file (10000 entries) | 0.381 | 0.170 | 2.24x |
| scale: readdir (1000 entries) | 30.160 | 12.721 | 2.37x |

All operation p50/p95 values, sample counts, timestamps and environment details
are in [statement-cache.json](benchmarks/results/statement-cache.json). Metadata
operations improve consistently here. Large CAS writes remain dominated by
content work and show substantial run-to-run variation: 4 MiB write p50s are
7.192–8.142 ms before and 6.535–9.851 ms after (a slower cached median). These
results do not establish a universal speedup or a Cloudflare improvement.

The cache is keyed by SQL text, rebinds parameters on every operation, and is
cleared by `exec()` and `close()`. It changes no Durable Object adapter code:
`storage.sql.exec` exposes no prepared-statement handle for this local cache.

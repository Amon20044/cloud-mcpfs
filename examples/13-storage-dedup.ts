/**
 * 13 · Storage: chunking, dedup and cheap copies
 *
 * Small files live inline in SQLite. Larger ones are cut into content-defined
 * chunks (FastCDC, about 64 KiB on average) and stored once by hash, so a new
 * version that changes a few bytes only stores the chunks around the change,
 * and forks and copies cost almost nothing.
 *
 * With R2_* or S3_* set (see packages/sdk/README.md), the chunks go to that
 * bucket instead of memory; the example itself doesn't change.
 *
 *   pnpm start 13-storage-dedup.ts
 */
import { expect, openDrive, show, step, title } from "./_shared/drive.ts";

// Opt in to bucket settings from the environment for this example only.
const drive = openDrive({ env: process.env });
const fs = drive.vfs;
const kb = (n: number) => `${(n / 1024).toFixed(0)} KiB`;

/** About 1.2 MiB of varied, repeatable text (a small PRNG, so every run stores the same bytes). */
function dataset(): string {
  let seed = 42;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const rows = ["id,customer,amount,currency"];
  for (let i = 0; i < 45_000; i++) rows.push(`${i},cust-${Math.floor(rand() * 1e6)},${(rand() * 500).toFixed(2)},EUR`);
  return rows.join("\n") + "\n";
}

title("13 · Storage: chunking, dedup and cheap copies");
show("blob backend", drive.blobBackend);

const usage = (label: string) => {
  const s = fs.statfs();
  show(label, { logical: kb(s.totalLogicalAllBranches), stored: kb(s.physicalCasBytes), chunks: s.uniqueBlobs, saved: `${s.dedupSavingsPct}%` });
  return s;
};

const data = dataset();
step(`Write a ${kb(data.length)} export`);
await fs.writeFile("/exports/2026-12.csv", data, { createParents: true });
const first = usage("after first write");

step("Change one row in the middle and save it as a new file");
const edited = data.replace("\n20000,", "\n20000,FIXED-");
await fs.writeFile("/exports/2026-12-fixed.csv", edited);
const second = usage("after near-copy");
show(`new bytes stored for a ${kb(edited.length)} file`, kb(second.physicalCasBytes - first.physicalCasBytes));

step("Fork the whole drive: no chunks are copied");
fs.fork("main", "experiment");
await fs.appendFile("/exports/2026-12.csv", "45000,cust-1,1.00,EUR\n", { branch: "experiment" });
const third = usage("after fork + append on the fork");

step("Small files stay inline in SQLite");
await fs.writeFile("/exports/README.md", "Monthly exports. Do not edit by hand.\n");
show("README stat", { size: fs.stat("/exports/README.md").size, chunks: fs.statfs().uniqueBlobs - third.uniqueBlobs });

expect(second.physicalCasBytes - first.physicalCasBytes < 512 * 1024, "a one-row change stores far less than the file");
expect(second.dedupSavingsPct > 40, "dedup saved space");
drive.close();

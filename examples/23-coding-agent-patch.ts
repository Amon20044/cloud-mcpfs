/**
 * 23 · Coding agent: patch, rename, test, merge
 *
 * The loop a coding agent runs on a repo: propose a unified diff, preview it,
 * apply it with an optimistic version check, rename a symbol across files
 * (dry run first), run the tests against the branch, and only then merge.
 * Checksums prove main didn't move while the agent worked.
 *
 *   pnpm start 23-coding-agent-patch.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, openDrive, seedProject, show, showBranchDiff, step, title } from "./_shared/drive.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);
const branch = "agent/fix-rounding";
fs.fork("main", branch);
const mainBefore = await fs.checksum("/repo/src/total.ts");

title("23 · Coding agent: patch, rename, test, merge");

step("Preview a unified diff before touching the file");
const patch = [
  "--- a/repo/src/total.ts",
  "+++ b/repo/src/total.ts",
  "@@ -5,4 +5,4 @@",
  " export function total(items: { price: number; qty: number }[], taxRate: number): number {",
  "-  // TODO: round to cents",
  "-  return subtotal(items) * (1 + taxRate);",
  "+  const raw = subtotal(items) * (1 + taxRate);",
  "+  return Math.round(raw * 100) / 100;",
  " }",
  "",
].join("\n");
const preview = await fs.previewPatch("/repo/src/total.ts", patch, { branch });
show("preview", { hunks: preview.hunksApplied, added: preview.added, removed: preview.removed });

step("Apply it, pinned to the version the agent read");
const { version } = fs.stat("/repo/src/total.ts", { branch });
const applied = await fs.applyPatch("/repo/src/total.ts", patch, { branch, expectedVersion: version });
show("applied", { version: applied.stat.version });

step("Rename taxRate to rate across src/: dry run, then for real");
const dry = await fs.replaceInFiles("taxRate", "rate", { rootPath: "/repo/src", branch, dryRun: true });
show("dry run", dry);
await fs.replaceInFiles("taxRate", "rate", { rootPath: "/repo/src", branch });

step("Add a regression test and run the tests from the branch");
await fs.appendFile("/repo/src/total.test.ts", "console.assert(total([{ price: 10.05, qty: 1 }], 0.1) === 11.06);\n", { branch });
const work = mkdtempSync(join(tmpdir(), "mcpfs-ci-"));
for (const name of ["total", "total.test"]) {
  const source = await fs.readText(`/repo/src/${name}.ts`, { branch });
  writeFileSync(join(work, `${name}.mjs`), stripTypeScriptTypes(source).replaceAll('"./total.ts"', '"./total.mjs"'));
}
const failures: string[] = [];
const assert = console.assert;
console.assert = (ok: unknown, ...msg: unknown[]) => void (ok || failures.push(String(msg[0] ?? "assertion failed")));
await import(pathToFileURL(join(work, "total.test.mjs")).href);
console.assert = assert;
rmSync(work, { recursive: true, force: true });
show("tests", failures.length ? failures : "all passed");

step("Merge only if main didn't move and the tests passed");
const mainNow = await fs.checksum("/repo/src/total.ts");
show("main unchanged since the agent started", mainNow.digest === mainBefore.digest);
await showBranchDiff(drive, "main", branch);
if (failures.length === 0 && mainNow.digest === mainBefore.digest) {
  const merge = await fs.merge(branch, "main");
  show("merge", { ok: merge.ok, applied: merge.applied });
}

expect(failures.length === 0, "tests pass on the branch");
expect((await fs.readText("/repo/src/total.ts")).includes("Math.round(raw * 100)"), "patch merged");
drive.close();

/**
 * 03 · Branches and merge
 *
 * Fork a workspace in O(1), let work happen on the branch, review the diff,
 * and merge it back with a three-way merge that reports conflicts.
 *
 *   pnpm start 03-branches-and-merge.ts
 */
import { expect, openDrive, seedProject, show, step, title } from "./_shared/drive.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);

title("03 · Branches and merge");

step("Fork main into a feature branch (copy-on-write, nothing is copied)");
fs.fork("main", "feature/rounding");
await fs.editFile("/repo/src/total.ts", "  // TODO: round to cents\n  return subtotal(items) * (1 + taxRate);",
  "  return Math.round(subtotal(items) * (1 + taxRate) * 100) / 100;", { branch: "feature/rounding" });
await fs.writeFile("/repo/CHANGELOG.md", "- Round totals to cents\n", { branch: "feature/rounding" });

step("main is untouched");
show("main has the TODO", (await fs.readText("/repo/src/total.ts")).includes("TODO"));

step("Review: diff main against the branch");
show("diff", fs.diff("main", "feature/rounding").map((d) => `${d.kind.padEnd(8)} ${d.path}`));

step("Merge the branch into main");
const merge = await fs.merge("feature/rounding", "main");
show("merge", { ok: merge.ok, applied: merge.applied, conflicts: merge.conflicts.length });

step("Two branches change the same file: the merge stops and names the conflict");
fs.fork("main", "a");
fs.fork("main", "b");
await fs.writeFile("/repo/README.md", "# Billing (A)\n", { branch: "a" });
await fs.writeFile("/repo/README.md", "# Billing (B)\n", { branch: "b" });
await fs.merge("a", "main");
const clash = await fs.merge("b", "main", { strategy: "abort" });
show("abort strategy", { ok: clash.ok, conflicts: clash.conflicts.map((c) => c.path) });
const theirs = await fs.merge("b", "main", { strategy: "theirs" });
show("theirs strategy", { ok: theirs.ok, readme: (await fs.readText("/repo/README.md")).trim() });

show("branches", fs.listBranches().map((b) => b.name));

expect(merge.ok && (await fs.readText("/repo/CHANGELOG.md")).includes("Round"), "feature merged into main");
expect(!clash.ok && clash.conflicts.length === 1, "conflict detected");
expect((await fs.readText("/repo/README.md")).includes("(B)"), "theirs won");
drive.close();

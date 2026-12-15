/**
 * 02 · Precise edits
 *
 * The edit calls agents use instead of rewriting whole files: string replace,
 * line ranges, unified-diff patches, optimistic concurrency and version history.
 *
 *   pnpm start 02-precise-edits.ts
 */
import { expect, openDrive, seedProject, show, step, title } from "./_shared/drive.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);
const file = "/repo/src/total.ts";

title("02 · Precise edits");

step("Replace one exact string (fails if it is missing or ambiguous)");
const edit = await fs.editFile(file, "  // TODO: round to cents\n", "");
show("replacements", edit.replacements);

step("Replace a line range");
show("before, lines 5-7", (await fs.cat(file, { startLine: 5, endLine: 7, numberLines: true })).content);
await fs.editLines(file, {
  startLine: 6,
  endLine: 6,
  replacement: "  return Math.round(subtotal(items) * (1 + taxRate) * 100) / 100;",
});
show("after", (await fs.cat(file, { startLine: 5, endLine: 7, numberLines: true })).content);

step("Preview, then apply, a unified diff");
const patch = [
  "--- a/repo/src/total.ts",
  "+++ b/repo/src/total.ts",
  "@@ -1,3 +1,4 @@",
  "+/** Sum of price × quantity, before tax. */",
  " export function subtotal(items: { price: number; qty: number }[]): number {",
  "   return items.reduce((sum, i) => sum + i.price * i.qty, 0);",
  " }",
].join("\n");
const preview = await fs.previewPatch(file, patch);
show("preview", { ok: preview.ok, hunks: preview.hunksApplied, added: preview.added });
const applied = await fs.applyPatch(file, patch);
show("applied", { hunks: applied.hunksApplied, added: applied.added, removed: applied.removed });

step("Optimistic concurrency: a stale writer is rejected, not silently merged");
const current = fs.stat(file).version;
try {
  await fs.writeFile(file, "clobbered\n", { expectedVersion: current - 1 });
  throw new Error("stale write was accepted");
} catch (err) {
  show("stale write", (err as { code?: string }).code ?? String(err));
}

step("Every write is a version you can list and restore");
const versions = fs.listVersions(file);
show("versions", versions.map((v) => `v${v.version}  ${v.size} bytes`));
await fs.restoreVersion(file, 1);
show("restored v1, first line", (await fs.head(file, 1)).content);

expect((await fs.readText(file)).includes("TODO: round to cents"), "restore brought back v1");
expect(fs.listVersions(file).length >= 4, "history kept every version");
drive.close();

/**
 * 04 · Snapshots and undo
 *
 * Checkpoint before letting an agent loose, roll the whole branch back when it
 * goes wrong, and recover single files from the trash.
 *
 *   pnpm start 04-snapshots-and-undo.ts
 */
import { expect, openDrive, seedProject, show, step, title } from "./_shared/drive.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);

title("04 · Snapshots and undo");

step("Take a named snapshot before risky work");
const snap = fs.snapshot("before-cleanup", { message: "Checkpoint before the cleanup agent runs" });
show("snapshot", { name: snap.name, branch: snap.branch, message: snap.message });

step("The agent 'cleans up' a bit too hard");
fs.rm("/repo/docs", { recursive: true });
await fs.writeFile("/repo/README.md", "(empty)\n");
show("tree after cleanup", fs.tree("/repo"));

step("Restore the snapshot: the whole branch goes back");
fs.restore("before-cleanup");
show("tree after restore", fs.tree("/repo"));

step("Trash is the soft delete: one file, recoverable");
const entry = fs.trash("/repo/docs/onboarding.md");
show("trashed", { id: entry.id, path: entry.originalPath });
show("in trash", fs.listTrash().map((t) => t.originalPath));
const back = fs.restoreTrash(entry.id);
show("restored to", back.restoredPath);

expect((await fs.readText("/repo/README.md")).startsWith("# Billing"), "README restored");
expect((await fs.readText("/repo/docs/tax.md")).includes("whole cents"), "docs restored");
expect(fs.listTrash().length === 0, "trash emptied by restore");
drive.close();

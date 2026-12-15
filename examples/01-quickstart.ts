/**
 * 01 · Quickstart
 *
 * Open a drive, write a few files, and read them back with Linux-style calls.
 * Everything runs in memory: no server, no keys, no disk.
 *
 *   pnpm start 01-quickstart.ts
 */
import { expect, openDrive, show, step, title } from "./_shared/drive.ts";

const drive = openDrive();
const fs = drive.vfs;

title("01 · Quickstart");

step("Write files (parents are created for you)");
await fs.writeFile("/notes/today.md", "# Today\n\n- ship the examples\n- review PRs\n", { createParents: true });
await fs.writeFile("/notes/ideas.md", "Agents should never lose work.\n", { createParents: true });

step("ls, cat and stat");
show("ls /notes", fs.readdir("/notes").map((e) => e.name));
show("cat /notes/today.md", await fs.readText("/notes/today.md"));
const stat = fs.stat("/notes/today.md");
show("stat", { size: stat.size, version: stat.version, mode: stat.modeString });

step("Append, then read a line range with numbers (like sed -n / nl)");
await fs.appendFile("/notes/today.md", "- write the README\n");
show("cat -n lines 3-5", (await fs.cat("/notes/today.md", { startLine: 3, endLine: 5, numberLines: true })).content);

step("tree /");
show("tree", fs.tree("/"));

expect((await fs.readText("/notes/today.md")).includes("write the README"), "append landed");
expect(fs.stat("/notes/today.md").version === 2, "append bumped the version");
drive.close();

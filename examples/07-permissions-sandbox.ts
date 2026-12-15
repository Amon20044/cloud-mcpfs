/**
 * 07 · Permissions and sandboxing
 *
 * Give each agent only what it needs: read, write or admin scopes, a path jail,
 * a branch allowlist, and tool lists trimmed before the model ever sees them.
 *
 *   pnpm start 07-permissions-sandbox.ts
 */
import type { ActorContext } from "@cloud-mcpfs/core";
import { createToolExecutor, selectMcpfsTools } from "@cloud-mcpfs/sdk";
import { expect, openDrive, seedProject, show, step, title } from "./_shared/drive.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);
fs.fork("main", "agent/scratch");

title("07 · Permissions and sandboxing");

async function attempt(label: string, run: () => unknown): Promise<string> {
  try {
    await run();
    return `${label}: allowed`;
  } catch (err) {
    return `${label}: ${(err as { code?: string }).code ?? (err as Error).message}`;
  }
}

step("A reviewer that can only read");
const reviewer: ActorContext = { agent: "reviewer", scopes: ["read"] };
show("reviewer", [
  await attempt("read README", () => fs.readText("/repo/README.md", { actor: reviewer })),
  await attempt("write README", () => fs.writeFile("/repo/README.md", "x", { actor: reviewer })),
]);

step("A writer jailed to /repo/docs on its own branch");
const docsBot: ActorContext = {
  agent: "docs-bot",
  scopes: ["write"],
  allowedPrefixes: ["/repo/docs"],
  allowedBranches: ["agent/scratch"],
};
show("docs-bot", [
  await attempt("write docs on its branch", () =>
    fs.writeFile("/repo/docs/faq.md", "# FAQ\n", { branch: "agent/scratch", actor: docsBot })),
  await attempt("write src on its branch", () =>
    fs.writeFile("/repo/src/hack.ts", "", { branch: "agent/scratch", actor: docsBot })),
  await attempt("write docs on main", () =>
    fs.writeFile("/repo/docs/faq.md", "# FAQ\n", { branch: "main", actor: docsBot })),
  await attempt("run gc", () => fs.gc({ actor: docsBot })),
]);

step("Trim the tool list itself: the model never sees tools it can't use");
const all = selectMcpfsTools();
const readOnly = selectMcpfsTools({ readOnly: true });
const noDeletes = selectMcpfsTools({ categories: ["read", "write"], exclude: ["fs_rm", "fs_trash"] });
show("tool counts", { all: all.length, readOnly: readOnly.length, readWriteWithoutDeletes: noDeletes.length });

step("Pin a branch so tool calls can't wander off it");
const execute = createToolExecutor(fs, { branch: "agent/scratch", lockBranch: true, actor: docsBot });
await execute("fs_write", { path: "/repo/docs/pinned.md", content: "written on the pinned branch\n", branch: "main" });
show("pinned.md on main", await attempt("read on main", () => fs.readText("/repo/docs/pinned.md")));
show("pinned.md on agent/scratch", (await fs.readText("/repo/docs/pinned.md", { branch: "agent/scratch" })).trim());

expect(readOnly.every((t) => t.category === "read" || t.category === "search" || t.name === "memory_recall" || t.name === "fs_statfs"), "read-only list holds");
expect(!noDeletes.some((t) => t.name === "fs_rm"), "fs_rm excluded");
drive.close();

/**
 * 22 · Multi-agent sandbox
 *
 * Three agents share one workspace without stepping on each other: each gets
 * its own branch and a path jail, they run at the same time, and an editor
 * merges their branches. The audit log records who did what, where.
 *
 *   pnpm start 22-multi-agent-sandbox.ts
 */
import type { ActorContext } from "@cloud-mcpfs/core";
import { createToolExecutor } from "@cloud-mcpfs/sdk";
import { expect, openDrive, seedProject, show, step, title } from "./_shared/drive.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);

title("22 · Multi-agent sandbox");

interface Agent {
  actor: ActorContext;
  branch: string;
  work: (call: (tool: string, args: Record<string, unknown>) => Promise<unknown>) => Promise<void>;
}

const agents: Agent[] = [
  {
    branch: "agent/researcher",
    actor: { agent: "researcher", scopes: ["read", "write"], allowedPrefixes: ["/repo/research"], allowedBranches: ["agent/researcher"] },
    async work(call) {
      await call("fs_write", {
        path: "/repo/research/rounding.md",
        content: "# Rounding options\n\n- Banker's rounding: fair on average, surprises customers.\n- Half up to cents: what the tax doc asks for.\n",
        createParents: true,
      });
    },
  },
  {
    branch: "agent/coder",
    actor: { agent: "coder", scopes: ["read", "write"], allowedPrefixes: ["/repo/src"], allowedBranches: ["agent/coder"] },
    async work(call) {
      await call("fs_edit", {
        path: "/repo/src/total.ts",
        oldString: "  return subtotal(items) * (1 + taxRate);",
        newString: "  return Math.round(subtotal(items) * (1 + taxRate) * 100) / 100;",
      });
      await call("fs_delete_lines", { path: "/repo/src/total.ts", startLine: 6, endLine: 6 });
    },
  },
  {
    branch: "agent/docs",
    actor: { agent: "docs", scopes: ["read", "write"], allowedPrefixes: ["/repo/docs", "/repo/README.md"], allowedBranches: ["agent/docs"] },
    async work(call) {
      await call("fs_append", { path: "/repo/README.md", content: "\nTotals are rounded to whole cents.\n" });
      // Out of its jail: refused, and the agent carries on.
      await call("fs_write", { path: "/repo/src/total.ts", content: "oops" }).catch((err: Error) => console.log(`    docs    refused: ${err.message}`));
    },
  },
];

step("Fork a branch per agent and run them all at once");
for (const a of agents) fs.fork("main", a.branch);
await Promise.all(
  agents.map((a) => {
    // The branch is locked, so even a tool call naming another branch lands here.
    const execute = createToolExecutor(fs, { actor: a.actor, branch: a.branch, lockBranch: true });
    return a.work((tool, args) => execute(tool, args));
  }),
);

step("What each branch changed");
for (const a of agents) show(a.branch, (await fs.diff("main", a.branch)).map((d) => `${d.kind} ${d.path}`));

step("The editor merges them one by one");
for (const a of agents) {
  const merge = await fs.merge(a.branch, "main", { actor: { agent: "editor", scopes: ["read", "write", "admin"] } });
  show(`merge ${a.branch}`, { ok: merge.ok, applied: merge.applied, conflicts: merge.conflicts.length });
}

step("Audit log: who wrote what");
const writes = fs.auditLog({ limit: 50 }).filter((e) => e.agent !== "system" && e.agent !== "anonymous").reverse();
show("events", writes.map((e) => `${e.agent.padEnd(10)} ${e.op.padEnd(10)} ${e.branch.padEnd(17)} ${e.path}`));

expect((await fs.readText("/repo/src/total.ts")).includes("Math.round"), "coder's change merged");
expect((await fs.readText("/repo/README.md")).includes("whole cents"), "docs change merged");
expect(!(await fs.readText("/repo/src/total.ts")).includes("oops"), "jail held");
drive.close();

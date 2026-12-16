import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { dispatchMcpTool, LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter, type ActorContext } from "../src/index.ts";

// The audit log, statfs, diff and the branch and snapshot lists skipped the key's scopes,
// branch list and path jail: any key could read every agent's audit trail and see paths
// and branches it was not allowed to touch.

function setup() {
  const vfs = new LinuxVfsEngine({
    workspaceId: "w",
    sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")),
    blobs: new MemoryBlobStore(),
  });
  return vfs;
}

const reader: ActorContext = { agent: "reader", scopes: ["read"] };
const writer: ActorContext = { agent: "writer", scopes: ["read", "write"] };
const jailed: ActorContext = { agent: "jailed", scopes: ["read", "write"], allowedPrefixes: ["/team"], allowedBranches: ["main", "team-wip"] };
const admin: ActorContext = { agent: "ops", scopes: ["admin"] };

async function seed(vfs: LinuxVfsEngine) {
  await vfs.writeFile("/team/a.md", "a", { createParents: true });
  await vfs.writeFile("/secret/plan.md", "s", { createParents: true });
  vfs.snapshot("s-main");
  vfs.fork("main", "team-wip");
  vfs.fork("main", "private");
  vfs.snapshot("s-private", { branch: "private" });
  await vfs.writeFile("/team/b.md", "b", { branch: "team-wip" });
  await vfs.writeFile("/secret/more.md", "m", { branch: "team-wip", createParents: true });
}

describe("scope checks on the read-only tools", () => {
  it("keeps the audit log and statfs for admin keys", async () => {
    const vfs = setup();
    await seed(vfs);
    for (const actor of [reader, writer]) {
      await expect(dispatchMcpTool(vfs, "fs_audit", {}, actor)).rejects.toMatchObject({ code: "EACCES" });
      await expect(dispatchMcpTool(vfs, "fs_statfs", {}, actor)).rejects.toMatchObject({ code: "EACCES" });
    }
    expect(((await dispatchMcpTool(vfs, "fs_audit", {}, admin)) as unknown[]).length).toBeGreaterThan(0);
    expect(await dispatchMcpTool(vfs, "fs_statfs", {}, admin)).toMatchObject({ files: expect.any(Number) });
  });

  it("lists only the branches and snapshots a key may use", async () => {
    const vfs = setup();
    await seed(vfs);
    const branches = (await dispatchMcpTool(vfs, "fs_branches", {}, jailed)) as { name: string }[];
    expect(branches.map((b) => b.name).sort()).toEqual(["main", "team-wip"]);
    const snaps = (await dispatchMcpTool(vfs, "fs_snapshots", {}, jailed)) as { name: string }[];
    expect(snaps.map((s) => s.name)).toEqual(["s-main"]);
    // No allowlist: everything, as before.
    expect(((await dispatchMcpTool(vfs, "fs_branches", {}, reader)) as unknown[]).length).toBe(3);
  });

  it("diffs only refs and paths the key may read", async () => {
    const vfs = setup();
    await seed(vfs);
    const diff = (await dispatchMcpTool(vfs, "fs_diff", { from: "main", to: "team-wip" }, jailed)) as { path: string }[];
    expect(diff.map((d) => d.path)).toEqual(["/team/b.md"]);
    const full = (await dispatchMcpTool(vfs, "fs_diff", { from: "main", to: "team-wip" }, reader)) as { path: string }[];
    expect(full.map((d) => d.path)).toEqual(["/secret/more.md", "/team/b.md"]);
    await expect(dispatchMcpTool(vfs, "fs_diff", { from: "main", to: "private" }, jailed)).rejects.toMatchObject({ code: "EACCES" });
    await expect(dispatchMcpTool(vfs, "fs_diff", { from: "snap:s-private", to: "main" }, jailed)).rejects.toMatchObject({ code: "EACCES" });
  });

  it("leaves direct engine calls without an actor unchanged", async () => {
    const vfs = setup();
    await seed(vfs);
    expect(vfs.listBranches().length).toBe(3);
    expect(vfs.auditLog().length).toBeGreaterThan(0);
    expect(vfs.statfs().files).toBeGreaterThan(0);
  });
});

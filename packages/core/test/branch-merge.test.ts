import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter, PosixError } from "../src/index.ts";

function makeVfs() {
  const db = new DatabaseSync(":memory:");
  const sql = new NodeSqliteAdapter(db);
  const blobs = new MemoryBlobStore();
  return { vfs: new LinuxVfsEngine({ workspaceId: "branch-test", sql, blobs }), blobs };
}

describe("O(1) CoW Forking, Snapshots, 3-Way Merge & Optimistic Concurrency", () => {
  it("isolates forked branches from parent mutations after fork point", async () => {
    const { vfs } = makeVfs();
    await vfs.writeFile("/config.json", '{"v":1}');
    vfs.fork("main", "agent-a");

    // Mutate main AFTER fork -> agent-a MUST still see v1!
    await vfs.writeFile("/config.json", '{"v":2}', { branch: "main" });
    expect(await vfs.readText("/config.json", { branch: "main" })).toBe('{"v":2}');
    expect(await vfs.readText("/config.json", { branch: "agent-a" })).toBe('{"v":1}');

    // Mutate agent-a -> main stays untouched!
    await vfs.writeFile("/agent-note.md", "private scratchpad", { branch: "agent-a" });
    expect(() => vfs.stat("/agent-note.md", { branch: "main" })).toThrowError(/ENOENT/);
    expect(await vfs.readText("/agent-note.md", { branch: "agent-a" })).toBe("private scratchpad");
  });

  it("handles 3-way merge cleanly and detects real path conflicts without corrupting target", async () => {
    const { vfs } = makeVfs();
    await vfs.writeFile("/shared.txt", "base");
    await vfs.writeFile("/readme.md", "v0");

    vfs.fork("main", "feat-1");
    await vfs.writeFile("/added-by-feat.txt", "new feature", { branch: "feat-1" });
    await vfs.writeFile("/readme.md", "v1-main", { branch: "main" });

    // Non-overlapping edits merge cleanly
    const clean = await vfs.merge("feat-1", "main");
    expect(clean.ok).toBe(true);
    expect(clean.applied).toBe(1);
    expect(await vfs.readText("/added-by-feat.txt", { branch: "main" })).toBe("new feature");
    expect(await vfs.readText("/readme.md", { branch: "main" })).toBe("v1-main");

    // Conflicting edits on /shared.txt
    vfs.fork("main", "feat-conflict");
    await vfs.writeFile("/shared.txt", "from-main", { branch: "main" });
    await vfs.writeFile("/shared.txt", "from-branch", { branch: "feat-conflict" });

    const blocked = await vfs.merge("feat-conflict", "main");
    expect(blocked.ok).toBe(false);
    expect(blocked.conflicts.length).toBe(1);
    expect(blocked.conflicts[0]!.path).toBe("/shared.txt");
    expect(await vfs.readText("/shared.txt", { branch: "main" })).toBe("from-main");

    // Explicit strategy: theirs resolves cleanly
    const forced = await vfs.merge("feat-conflict", "main", { strategy: "theirs" });
    expect(forced.ok).toBe(true);
    expect(await vfs.readText("/shared.txt", { branch: "main" })).toBe("from-branch");
  });

  it("enforces optimistic concurrency (expectedVersion) and advisory flock", async () => {
    const { vfs } = makeVfs();
    const st = await vfs.writeFile("/state.json", '{"n":0}');
    expect(st.version).toBe(1);

    await vfs.writeFile("/state.json", '{"n":1}', { expectedVersion: 1 });
    await expect(vfs.writeFile("/state.json", '{"n":2}', { expectedVersion: 1 })).rejects.toThrowError(/EAGAIN/);

    const agent1 = { agent: "agent-1" };
    const agent2 = { agent: "agent-2" };
    vfs.flock("/state.json", "exclusive", { actor: agent1, ttlMs: 10_000 });
    await expect(vfs.writeFile("/state.json", '{"n":3}', { actor: agent2 })).rejects.toThrowError(PosixError);
    vfs.funlock("/state.json", { actor: agent1 });
    const ok = await vfs.writeFile("/state.json", '{"n":3}', { actor: agent2 });
    expect(ok.version).toBe(3);
  });

  it("spawns 100 CoW forks over a shared workspace with >85% dedup savings", async () => {
    const { vfs } = makeVfs();
    const shared = new Uint8Array(64 * 1024).fill(0xab);
    await vfs.writeFile("/base.bin", shared);

    for (let i = 0; i < 100; i++) {
      const b = `agent-${i}`;
      vfs.fork("main", b);
      await vfs.writeFile("/delta.txt", `agent ${i} scratch`, { branch: b });
    }

    const stats = vfs.statfs("main");
    expect(stats.branches).toBe(101);
    expect(stats.physicalCasBytes).toBe(64 * 1024);
    expect(stats.dedupSavingsPct).toBeGreaterThan(95);
  });
});

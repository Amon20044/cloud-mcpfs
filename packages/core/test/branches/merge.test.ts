import { describe, expect, it } from "vitest";
import { AgentMemory, MemoryBlobStore, PosixError } from "../../src/index.ts";
import { createTestEngine, deferred, hookedBlobStore, seededBytes } from "../support/engine.ts";

/**
 * A merge lands an agent's branch on a shared one. It has to land whole or not at all, carry
 * everything that changed (not only bytes), never overwrite what the target changed in the
 * meantime, and not report the same change as a conflict every time the branches meet.
 */

function code(err: unknown): string | undefined {
  return err instanceof PosixError ? err.code : undefined;
}

describe("merge", () => {
  it("changes nothing on the target when one path cannot be written", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/b.txt", "b0");
    vfs.fork("main", "feature");
    await vfs.writeFile("/a.txt", "a1", { branch: "feature" });
    await vfs.writeFile("/b.txt", "b1", { branch: "feature" });
    vfs.flock("/b.txt", "exclusive", { branch: "main", actor: { agent: "other" } });

    const err = await vfs.merge("feature", "main").catch((e: unknown) => e);
    expect(code(err)).toBe("EAGAIN");
    expect(() => vfs.stat("/a.txt", { branch: "main" })).toThrowError(/ENOENT/);
    expect(await vfs.readText("/b.txt", { branch: "main" })).toBe("b0");
  });

  it("carries extended attributes, also on files whose bytes did not change", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/doc.md", "same bytes");
    vfs.fork("main", "feature");
    vfs.setXattr("/doc.md", "user.reviewed", "yes", { branch: "feature" });
    await vfs.writeFile("/new.md", "new", { branch: "feature" });
    vfs.setXattr("/new.md", "user.owner", "agent-7", { branch: "feature" });

    const res = await vfs.merge("feature", "main");
    expect(res).toMatchObject({ ok: true, applied: 2 });
    expect(vfs.getXattr("/doc.md", "user.reviewed")).toBe("yes");
    expect(vfs.getXattr("/new.md", "user.owner")).toBe("agent-7");
  });

  it("carries a removed attribute and a permission change", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/run.sh", "echo hi");
    vfs.setXattr("/run.sh", "user.draft", "1");
    vfs.fork("main", "feature");
    vfs.removeXattr("/run.sh", "user.draft", { branch: "feature" });
    vfs.chmod("/run.sh", 0o755, { branch: "feature" });

    expect((await vfs.merge("feature", "main")).ok).toBe(true);
    expect(vfs.getXattr("/run.sh", "user.draft")).toBeNull();
    expect(vfs.stat("/run.sh").mode & 0o777).toBe(0o755);
  });

  it("does not report a change merged before as a conflict on the next merge", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/x.txt", "v0");
    vfs.fork("main", "feature");
    await vfs.writeFile("/x.txt", "v1", { branch: "feature" });
    expect((await vfs.merge("feature", "main")).ok).toBe(true);

    await vfs.writeFile("/x.txt", "v2", { branch: "feature" });
    const again = await vfs.merge("feature", "main");
    expect(again).toMatchObject({ ok: true, applied: 1, conflicts: [] });
    expect(await vfs.readText("/x.txt")).toBe("v2");
  });

  it("keeps a conflict resolved with ours resolved on the next merge", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/x.txt", "v0");
    vfs.fork("main", "feature");
    await vfs.writeFile("/x.txt", "feature", { branch: "feature" });
    await vfs.writeFile("/x.txt", "main");
    expect((await vfs.merge("feature", "main")).ok).toBe(false);
    expect((await vfs.merge("feature", "main", { strategy: "ours" })).ok).toBe(true);

    await vfs.writeFile("/other.txt", "more work", { branch: "feature" });
    const next = await vfs.merge("feature", "main");
    expect(next).toMatchObject({ ok: true, applied: 1 });
    expect(await vfs.readText("/x.txt")).toBe("main");
  });

  it("merges back cleanly after the target was merged into the source", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/shared.txt", "v0");
    vfs.fork("main", "session");
    await vfs.writeFile("/shared.txt", "main v1");
    expect((await vfs.merge("main", "session")).ok).toBe(true);
    await vfs.writeFile("/shared.txt", "session v2", { branch: "session" });

    const back = await vfs.merge("session", "main");
    expect(back).toMatchObject({ ok: true, applied: 1 });
    expect(await vfs.readText("/shared.txt")).toBe("session v2");
  });

  it("never overwrites a write that lands on the target while the merge runs", async () => {
    const gate = deferred();
    let paused = false;
    const inner = new MemoryBlobStore();
    const blobs = hookedBlobStore(inner, {
      async beforeGet() {
        if (paused) return;
        paused = true;
        await gate.promise;
      },
    });
    const { vfs } = createTestEngine({ blobs, config: { inlineThresholdBytes: 16 } });
    await vfs.writeFile("/p.bin", seededBytes(4096, 1));
    vfs.fork("main", "feature");
    await vfs.writeFile("/p.bin", seededBytes(4096, 2), { branch: "feature" });

    const merging = vfs.merge("feature", "main");
    const concurrent = vfs.writeFile("/p.bin", "main edit");
    // If the merge waits on storage, let the concurrent write finish first, then release it.
    setTimeout(() => gate.resolve(), 20);
    const [res] = await Promise.all([merging, concurrent]);

    const now = await vfs.readText("/p.bin");
    if (res.ok) expect(now).toBe("main edit");
    else expect(res.conflicts.map((c) => c.path)).toEqual(["/p.bin"]);
  });

  it("reports deleting a directory in which the target added a file as a conflict", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/dir/old.txt", "old", { createParents: true });
    vfs.fork("main", "feature");
    vfs.rm("/dir", { branch: "feature", recursive: true });
    await vfs.writeFile("/dir/keep.txt", "added on main");

    const res = await vfs.merge("feature", "main");
    expect(res.ok).toBe(false);
    expect(res.conflicts.map((c) => c.path)).toEqual(["/dir"]);
    expect(await vfs.readText("/dir/keep.txt")).toBe("added on main");
    expect(await vfs.readText("/dir/old.txt")).toBe("old");

    const theirs = await vfs.merge("feature", "main", { strategy: "theirs" });
    expect(theirs.ok).toBe(true);
    expect(() => vfs.stat("/dir")).toThrowError(/ENOENT/);
  });

  it("starts from the fork point again after a restore rewinds the merge", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/x.txt", "v0");
    vfs.snapshot("before-merge");
    vfs.fork("main", "feature");
    await vfs.writeFile("/x.txt", "v1", { branch: "feature" });
    expect((await vfs.merge("feature", "main")).ok).toBe(true);
    vfs.restore("before-merge");
    expect(await vfs.readText("/x.txt")).toBe("v0");

    const again = await vfs.merge("feature", "main");
    expect(again).toMatchObject({ ok: true, applied: 1 });
    expect(await vfs.readText("/x.txt")).toBe("v1");
  });

  it("refuses to merge a branch into itself", async () => {
    const { vfs } = createTestEngine();
    expect(code(await vfs.merge("main", "main").catch((e: unknown) => e))).toBe("EINVAL");
  });

  it("shares stored chunks instead of copying them", async () => {
    const { vfs, memoryBlobs } = createTestEngine({ config: { inlineThresholdBytes: 16 } });
    vfs.fork("main", "feature");
    await vfs.writeFile("/big.bin", seededBytes(64 * 1024, 3), { branch: "feature" });
    const objects = (await memoryBlobs!.list!("")).length;
    expect((await vfs.merge("feature", "main")).ok).toBe(true);
    expect((await memoryBlobs!.list!("")).length).toBe(objects);
    expect(await vfs.readFile("/big.bin")).toEqual(seededBytes(64 * 1024, 3));
  });

  it("keeps supersede links when a memory session is consolidated", async () => {
    const { vfs } = createTestEngine();
    const mem = new AgentMemory(vfs);
    const old = await mem.remember({ tier: "semantic", key: "db", content: "PostgreSQL" });
    const { branch } = mem.startSession("s1");
    const sup = await mem.supersede(old.path, { tier: "semantic", key: "db", content: "SQLite", branch });

    const { merge } = await mem.consolidateSession(branch);
    expect(merge.ok).toBe(true);
    expect(vfs.getXattr(old.path, "memory.superseded_by")).toBe(sup.newPath);
    expect(vfs.getXattr(sup.newPath, "memory.supersedes")).toBe(old.path);
    const recalled = await mem.recall("SQLite PostgreSQL");
    expect(recalled.hits.map((h) => h.path)).toEqual([sup.newPath]);
  });
});

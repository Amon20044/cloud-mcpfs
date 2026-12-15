import { describe, expect, it } from "vitest";
import { applyUnifiedDiff, MemoryBlobStore, PosixError } from "../../src/index.ts";
import { createTestEngine, deferred, hookedBlobStore } from "../support/engine.ts";

/**
 * applyPatch and restoreVersion used to read the file, then write it back through a separate
 * path with its own version check. They now run through the same read-modify-write path as
 * append and the line editors: one read, one check against that read, and calls on the same
 * path through one engine run one at a time.
 */

const FIVE = "one\ntwo\nthree\nfour\nfive\n";

function patchLine(line: number, from: string, to: string): string {
  return ["--- a/f", "+++ b/f", `@@ -${line},1 +${line},1 @@`, `-${from}`, `+${to}`, ""].join("\n");
}

describe("applyUnifiedDiff", () => {
  it("applies several hunks and counts lines", () => {
    const diff = [
      "@@ -1,2 +1,2 @@",
      "-one",
      "+ONE",
      " two",
      "@@ -4,2 +4,3 @@",
      " four",
      "+four and a half",
      " five",
    ].join("\n");
    const out = applyUnifiedDiff(FIVE, diff, "/f");
    expect(out).toEqual({
      hunksApplied: 2,
      added: 2,
      removed: 1,
      content: "ONE\ntwo\nthree\nfour\nfour and a half\nfive\n",
    });
  });

  it("fails with EINVAL when the diff has no hunks", () => {
    expect(() => applyUnifiedDiff(FIVE, "not a diff", "/f")).toThrow(/^EINVAL/);
  });

  it("fails with EAGAIN when a context or removed line does not match", () => {
    expect(() => applyUnifiedDiff(FIVE, patchLine(2, "TWO", "2"), "/f")).toThrow(/^EAGAIN: patch delete mismatch at line 2/);
    expect(() => applyUnifiedDiff(FIVE, "@@ -3,1 +3,1 @@\n three\n", "/f")).not.toThrow();
    expect(() => applyUnifiedDiff(FIVE, "@@ -3,1 +3,1 @@\n THREE\n", "/f")).toThrow(/^EAGAIN: patch context mismatch/);
  });

  it("fails with EAGAIN when a hunk starts past the end", () => {
    expect(() => applyUnifiedDiff("a\n", patchLine(9, "x", "y"), "/f")).toThrow(/out of bounds/);
  });
});

describe("applyPatch runs through the read-modify-write path", () => {
  it("previewPatch and applyPatch agree", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/f", FIVE);
    const diff = patchLine(3, "three", "THREE");
    const preview = await vfs.previewPatch("/f", diff);
    const applied = await vfs.applyPatch("/f", diff);
    expect(await vfs.readText("/f")).toBe(preview.previewContent);
    expect(applied).toMatchObject({ hunksApplied: 1, added: 1, removed: 1 });
    expect(applied.stat.version).toBe(2);
  });

  it("an append started alongside a patch both land", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/f", FIVE);
    await Promise.all([vfs.appendFile("/f", "six\n"), vfs.applyPatch("/f", patchLine(1, "one", "ONE"))]);
    expect(await vfs.readText("/f")).toBe("ONE\ntwo\nthree\nfour\nfive\nsix\n");
  });

  it("patches to different lines started together all land, one version each", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/f", FIVE);
    const results = await Promise.all([
      vfs.applyPatch("/f", patchLine(1, "one", "1")),
      vfs.applyPatch("/f", patchLine(3, "three", "3")),
      vfs.applyPatch("/f", patchLine(5, "five", "5")),
    ]);
    expect(await vfs.readText("/f")).toBe("1\ntwo\n3\nfour\n5\n");
    expect(results.map((r) => r.stat.version).sort()).toEqual([2, 3, 4]);
  });

  it("a patch made stale by an edit queued ahead of it fails and leaves that edit in place", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/f", FIVE);
    const [edit, patch] = await Promise.allSettled([
      vfs.editLines("/f", { startLine: 2, endLine: 2, replacement: "deux" }),
      vfs.applyPatch("/f", patchLine(2, "two", "TWO")),
    ]);
    expect(edit.status).toBe("fulfilled");
    expect(patch.status).toBe("rejected");
    expect((patch as PromiseRejectedResult).reason).toBeInstanceOf(PosixError);
    expect(String((patch as PromiseRejectedResult).reason.message)).toMatch(/^EAGAIN/);
    expect(await vfs.readText("/f")).toBe("one\ndeux\nthree\nfour\nfive\n");
  });

  it("an expectedVersion that no longer holds fails before anything is written", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/f", FIVE);
    await vfs.appendFile("/f", "six\n");
    await expect(vfs.applyPatch("/f", patchLine(1, "one", "ONE"), { expectedVersion: 1 })).rejects.toThrow(/^EAGAIN: version conflict/);
    expect(await vfs.readText("/f")).toBe(FIVE + "six\n");
  });

  it("a write from another engine during the patch's read is never overwritten", async () => {
    const shared = new MemoryBlobStore();
    const base = createTestEngine({ blobs: shared, config: { inlineThresholdBytes: 4 } });
    let gate: Promise<void> | null = null;
    const readStarted = deferred();
    const paused = hookedBlobStore(shared, {
      async beforeGet() {
        if (!gate) return;
        const g = gate;
        gate = null;
        readStarted.resolve();
        await g;
      },
    });
    const a = createTestEngine({ db: base.db, blobs: paused, config: { inlineThresholdBytes: 4 } }).vfs;
    const b = createTestEngine({ db: base.db, blobs: shared, config: { inlineThresholdBytes: 4 } }).vfs;
    await b.writeFile("/f", FIVE);
    const release = deferred();
    gate = release.promise;
    const patching = a.applyPatch("/f", patchLine(1, "one", "ONE"));
    await readStarted.promise;
    await b.writeFile("/f", "replaced\n");
    release.resolve();
    await expect(patching).rejects.toThrow(/^EAGAIN/);
    expect(await b.readText("/f")).toBe("replaced\n");
  });

  it("a retried patch with the same idempotency key replays without patching twice", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/f", "x\n");
    const diff = "@@ -1,1 +1,2 @@\n x\n+y\n";
    const first = await vfs.applyPatch("/f", diff, { idempotencyKey: "p1" });
    const again = await vfs.applyPatch("/f", diff, { idempotencyKey: "p1" });
    expect(again).toEqual(first);
    expect(await vfs.readText("/f")).toBe("x\ny\n");
  });
});

describe("restoreVersion runs through the read-modify-write path", () => {
  async function threeVersions() {
    const engine = createTestEngine();
    await engine.vfs.writeFile("/doc", "v1\n");
    await engine.vfs.writeFile("/doc", "v2\n");
    await engine.vfs.writeFile("/doc", "v3\n");
    return engine;
  }

  it("restores as a new forward version", async () => {
    const { vfs } = await threeVersions();
    const out = await vfs.restoreVersion("/doc", 1);
    expect(out.restoredFromVersion).toBe(1);
    expect(out.stat.version).toBe(4);
    expect(await vfs.readText("/doc")).toBe("v1\n");
  });

  it("a retried restore with the same idempotency key replays once, with one audit entry", async () => {
    const { vfs } = await threeVersions();
    const first = await vfs.restoreVersion("/doc", 1, { idempotencyKey: "r1" });
    await vfs.appendFile("/doc", "more\n");
    const again = await vfs.restoreVersion("/doc", 1, { idempotencyKey: "r1" });
    expect(again).toEqual(first);
    expect(await vfs.readText("/doc")).toBe("v1\nmore\n");
    expect(vfs.auditLog({ limit: 50 }).filter((e) => e.op === "restore_version")).toHaveLength(1);
  });

  it("the same key for a different version is refused", async () => {
    const { vfs } = await threeVersions();
    await vfs.restoreVersion("/doc", 1, { idempotencyKey: "r1" });
    await expect(vfs.restoreVersion("/doc", 2, { idempotencyKey: "r1" })).rejects.toThrow(PosixError);
  });

  it("a restore over a version the caller has not seen fails and keeps that version", async () => {
    const { vfs } = await threeVersions();
    await expect(vfs.restoreVersion("/doc", 1, { expectedVersion: 2 })).rejects.toThrow(/^EAGAIN: version conflict/);
    expect(await vfs.readText("/doc")).toBe("v3\n");
  });

  it("an append queued ahead of a restore is not overwritten", async () => {
    const { vfs } = await threeVersions();
    const [append, restore] = await Promise.allSettled([vfs.appendFile("/doc", "more\n"), vfs.restoreVersion("/doc", 1)]);
    expect(append.status).toBe("fulfilled");
    expect(restore.status).toBe("rejected");
    expect(String((restore as PromiseRejectedResult).reason.message)).toMatch(/^EAGAIN/);
    expect(await vfs.readText("/doc")).toBe("v3\nmore\n");
  });
});

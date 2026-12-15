import { describe, expect, it } from "vitest";
import { createTestEngine } from "../support/engine.ts";

// ISS-06: restore deleted every file and directory change made after the snapshot, but
// left xattrs, the trash ledger and idempotency keys as they were, silently deleted
// every newer snapshot, and refused to run once a fork had been taken from a later point.

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

function setup() {
  const e = createTestEngine();
  const tick = () => e.clock.advance(1_000);
  return { ...e, tick };
}

describe("restore to a snapshot (ISS-06)", () => {
  it("brings files and directories back to the snapshot", async () => {
    const { vfs, tick } = setup();
    await vfs.writeFile("/a.txt", enc("v1"));
    vfs.mkdir("/dir");
    vfs.snapshot("s1");
    tick();
    await vfs.writeFile("/a.txt", enc("v2"));
    await vfs.writeFile("/b.txt", enc("new"));
    vfs.rmdir("/dir");

    vfs.restore("s1");
    expect(dec(await vfs.readFile("/a.txt"))).toBe("v1");
    expect(vfs.readdir("/").map((d) => d.name).sort()).toEqual(["a.txt", "dir"]);
  });

  it("rewinds extended attributes", async () => {
    const { vfs, tick } = setup();
    await vfs.writeFile("/a.txt", enc("x"));
    vfs.setXattr("/a.txt", "user.kept", "before");
    vfs.setXattr("/a.txt", "user.removed-later", "here");
    vfs.snapshot("s1");
    tick();
    vfs.setXattr("/a.txt", "user.kept", "after");
    vfs.setXattr("/a.txt", "user.added-later", "new");
    vfs.removeXattr("/a.txt", "user.removed-later");

    vfs.restore("s1");
    expect(vfs.listXattr("/a.txt")).toEqual({ "user.kept": "before", "user.removed-later": "here" });
    // Later writes must not bring the rewound values back.
    await vfs.writeFile("/other.txt", enc("y"));
    expect(vfs.listXattr("/a.txt")).toEqual({ "user.kept": "before", "user.removed-later": "here" });
  });

  it("keeps the trash in step with the restored tree", async () => {
    const { vfs, tick } = setup();
    await vfs.writeFile("/old-trash.txt", enc("old"));
    await vfs.writeFile("/live.txt", enc("live"));
    const old = vfs.trash("/old-trash.txt");
    tick();
    vfs.snapshot("s1");
    tick();
    vfs.restoreTrash(old.id); // brought back after the snapshot
    vfs.trash("/live.txt"); // trashed after the snapshot

    vfs.restore("s1");
    // At the snapshot /old-trash.txt was in the trash and /live.txt was not.
    expect(vfs.listTrash().map((t) => t.originalPath)).toEqual(["/old-trash.txt"]);
    expect(dec(await vfs.readFile("/live.txt"))).toBe("live");
    vfs.restoreTrash(old.id);
    expect(dec(await vfs.readFile("/old-trash.txt"))).toBe("old");
  });

  it("keeps newer snapshots, so a restore can be undone", async () => {
    const { vfs, tick } = setup();
    await vfs.writeFile("/a.txt", enc("v1"));
    vfs.snapshot("s1");
    tick();
    await vfs.writeFile("/a.txt", enc("v2"));
    vfs.snapshot("s2");
    tick();

    vfs.restore("s1");
    expect(vfs.listSnapshots().map((s) => s.name).sort()).toEqual(["s1", "s2"]);
    expect(dec(await vfs.readFile("/a.txt"))).toBe("v1");
    vfs.restore("s2");
    expect(dec(await vfs.readFile("/a.txt"))).toBe("v2");
  });

  it("works when a fork was taken after the snapshot, and leaves the fork alone", async () => {
    const { vfs, tick } = setup();
    await vfs.writeFile("/a.txt", enc("v1"));
    vfs.snapshot("s1");
    tick();
    await vfs.writeFile("/a.txt", enc("v2"));
    vfs.fork("main", "feature");

    vfs.restore("s1");
    expect(dec(await vfs.readFile("/a.txt"))).toBe("v1");
    expect(dec(await vfs.readFile("/a.txt", { branch: "feature" }))).toBe("v2");
  });

  it("lets an idempotent write made after the snapshot run again", async () => {
    const { vfs, tick } = setup();
    await vfs.writeFile("/a.txt", enc("v1"));
    vfs.snapshot("s1");
    tick();
    await vfs.writeFile("/a.txt", enc("agent edit"), { idempotencyKey: "edit-1" });

    vfs.restore("s1");
    // The agent retries the same call; the rewound edit must be applied again.
    await vfs.writeFile("/a.txt", enc("agent edit"), { idempotencyKey: "edit-1" });
    expect(dec(await vfs.readFile("/a.txt"))).toBe("agent edit");
  });
});

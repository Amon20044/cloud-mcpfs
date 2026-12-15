import { describe, expect, it } from "vitest";
import { createTestEngine, seededBytes } from "../support/engine.ts";

// ISS-01: gc marked live blobs by walking the directory tree with a hardcoded depth cap
// of 64, so chunks of any file nested deeper were treated as garbage and deleted.

async function deepPath(vfs: ReturnType<typeof createTestEngine>["vfs"], depth: number): Promise<string> {
  let dir = "";
  for (let i = 0; i < depth; i++) dir += `/d${i}`;
  vfs.mkdir(dir, { recursive: true });
  return `${dir}/payload.bin`;
}

describe("gc keeps blobs of deeply nested files (ISS-01)", () => {
  it("does not delete chunks of a file 80 folders deep", async () => {
    const { vfs, clock } = createTestEngine();
    const payload = seededBytes(96 * 1024, 11);
    const path = await deepPath(vfs, 80);
    await vfs.writeFile(path, payload);

    clock.advance(10 * 60_000);
    const report = await vfs.gc({ gracePeriodMs: 0 });

    expect(report.deletedBlobs).toBe(0);
    expect(await vfs.readFile(path)).toEqual(payload);
  });

  it("does not delete chunks of a deep file inside a trashed folder", async () => {
    const { vfs, clock } = createTestEngine();
    const payload = seededBytes(64 * 1024, 12);
    const path = await deepPath(vfs, 70);
    await vfs.writeFile(path, payload);
    const entry = vfs.trash("/d0");

    clock.advance(10 * 60_000);
    const report = await vfs.gc({ gracePeriodMs: 0 });
    expect(report.deletedBlobs).toBe(0);

    vfs.restoreTrash(entry.id);
    expect(await vfs.readFile(path)).toEqual(payload);
  });

  it("keeps deep files alive on forks and snapshots, and still reclaims real garbage", async () => {
    const { vfs, clock } = createTestEngine();
    const keep = seededBytes(48 * 1024, 13);
    const garbage = seededBytes(48 * 1024, 14);
    const path = await deepPath(vfs, 90);
    await vfs.writeFile(path, keep);
    vfs.snapshot("deep");
    vfs.fork("main", "agent-1");
    vfs.unlink(path);
    await vfs.writeFile("/tmp.bin", garbage);
    vfs.unlink("/tmp.bin");

    clock.advance(10 * 60_000);
    const report = await vfs.gc({ gracePeriodMs: 0 });

    expect(report.deletedBlobs).toBeGreaterThan(0);
    expect(await vfs.readFile(path, { branch: "agent-1" })).toEqual(keep);
    vfs.restore("deep");
    expect(await vfs.readFile(path)).toEqual(keep);
  });
});

describe("gc marking stays within SQLite bound-parameter limits", () => {
  it("keeps every chunk when more than 100 distinct files are live", async () => {
    const { vfs, clock } = createTestEngine();
    const files = Array.from({ length: 130 }, (_, i) => ({ path: `/f/${i}.bin`, data: seededBytes(17 * 1024, 1000 + i) }));
    vfs.mkdir("/f");
    for (const f of files) await vfs.writeFile(f.path, f.data);

    clock.advance(10 * 60_000);
    const report = await vfs.gc({ gracePeriodMs: 0 });

    expect(report.deletedBlobs).toBe(0);
    for (const f of [files[0]!, files[99]!, files[100]!, files[129]!]) {
      expect(await vfs.readFile(f.path)).toEqual(f.data);
    }
  });
});

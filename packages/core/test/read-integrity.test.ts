import { describe, expect, it } from "vitest";
import { MemoryBlobStore } from "../src/index.ts";
import { createTestEngine, seededBytes } from "./support/engine.ts";

// ISS-03: when a chunk or manifest row was missing, reads quietly returned zeros
// for the missing bytes. A filesystem must fail the read (EIO) instead.

function setup() {
  const blobs = new MemoryBlobStore();
  const first = createTestEngine({ blobs });
  // A second engine on the same database and bucket has a cold chunk cache, so
  // every read below really goes to storage.
  const reopen = () => createTestEngine({ db: first.db, blobs }).vfs;
  return { ...first, blobs, reopen };
}

describe("reads fail with EIO instead of returning zeros (ISS-03)", () => {
  it("fails when the file's manifest rows are gone", async () => {
    const { vfs, db, reopen } = setup();
    const st = await vfs.writeFile("/a.bin", seededBytes(80 * 1024, 1));
    db.prepare("DELETE FROM file_manifests WHERE content_hash = ?").run(st.contentHash);
    await expect(reopen().readFile("/a.bin")).rejects.toThrow(/^EIO/);
  });

  it("fails when the manifest has a hole in the middle", async () => {
    const { vfs, db, reopen } = setup();
    const st = await vfs.writeFile("/a.bin", seededBytes(200 * 1024, 2));
    const n = db.prepare("SELECT COUNT(*) AS n FROM file_manifests WHERE content_hash = ?").get(st.contentHash) as { n: number };
    expect(n.n).toBeGreaterThan(2);
    db.prepare("DELETE FROM file_manifests WHERE content_hash = ? AND ord = 1").run(st.contentHash);
    // Even a range read that never touches the hole must refuse a broken manifest.
    await expect(reopen().pread("/a.bin", 0, 10)).rejects.toThrow(/^EIO/);
  });

  it("fails when a chunk is missing from blob storage", async () => {
    const { vfs, blobs, reopen } = setup();
    await vfs.writeFile("/a.bin", seededBytes(80 * 1024, 3));
    const [firstKey] = [...blobs.objects.keys()];
    blobs.objects.delete(firstKey!);
    await expect(reopen().readFile("/a.bin")).rejects.toThrow(/^EIO/);
  });

  it("fails when a stored chunk is truncated", async () => {
    const { vfs, blobs, reopen } = setup();
    await vfs.writeFile("/a.bin", seededBytes(80 * 1024, 4));
    const [key, data] = [...blobs.objects.entries()][0]!;
    blobs.objects.set(key, data.subarray(0, data.byteLength - 1));
    await expect(reopen().readFile("/a.bin")).rejects.toThrow(/^EIO/);
  });

  it("fails when inline bytes do not match the recorded size", async () => {
    const { vfs, db, reopen } = setup();
    await vfs.writeFile("/small.txt", "hello inline world");
    db.prepare("UPDATE inode_revs SET inline_data = ? WHERE storage = 'inline'").run(new Uint8Array(3));
    await expect(reopen().readFile("/small.txt")).rejects.toThrow(/^EIO/);
  });

  it("restoreVersion of a version gc reclaimed fails instead of writing zeros as a new version", async () => {
    const { vfs, clock } = setup();
    await vfs.writeFile("/doc.bin", seededBytes(64 * 1024, 5));
    await vfs.writeFile("/doc.bin", seededBytes(64 * 1024, 6));
    clock.advance(10 * 60_000);
    await vfs.gc({ gracePeriodMs: 0 });

    const before = vfs.stat("/doc.bin");
    await expect(vfs.restoreVersion("/doc.bin", 1)).rejects.toThrow(/^EIO/);
    expect(vfs.stat("/doc.bin").version).toBe(before.version);
  });

  it("still reads healthy files, whole and by range", async () => {
    const { vfs, reopen } = setup();
    const data = seededBytes(150 * 1024, 7);
    await vfs.writeFile("/ok.bin", data);
    const fresh = reopen();
    expect(await fresh.readFile("/ok.bin")).toEqual(data);
    expect(await fresh.pread("/ok.bin", 70_000, 9_000)).toEqual(data.subarray(70_000, 79_000));
  });
});

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { chunkAndHash, LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter } from "../src/index.ts";

function seededBytes(size: number, seed = 1337): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed >>> 0;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

describe("FastCDC Content-Defined Chunking & R2 CAS deduplication", () => {
  it("shifts only local chunks when inserting bytes in the middle of a 1 MiB file", async () => {
    const orig = seededBytes(1024 * 1024, 42);
    const insert = new TextEncoder().encode("INSERTED_IN_THE_MIDDLE_OF_A_LARGE_FILE_BY_AN_AGENT");
    const mid = Math.floor(orig.byteLength / 2);
    const edited = new Uint8Array(orig.byteLength + insert.byteLength);
    edited.set(orig.subarray(0, mid), 0);
    edited.set(insert, mid);
    edited.set(orig.subarray(mid), mid + insert.byteLength);

    const a = await chunkAndHash(orig);
    const b = await chunkAndHash(edited);
    const setA = new Set(a.chunks.map((c) => c.hash));
    const reused = b.chunks.filter((c) => setA.has(c.hash));
    const reusedBytes = reused.reduce((s, c) => s + c.length, 0);

    // Expect > 75% of unmodified chunks to survive a mid-file byte insertion!
    expect(reusedBytes / edited.byteLength).toBeGreaterThan(0.75);
  });

  it("keeps <=16KiB files inline (0 blob puts) and deduplicates identical >16KiB files across paths & branches", async () => {
    const db = new DatabaseSync(":memory:");
    const sql = new NodeSqliteAdapter(db);
    const blobs = new MemoryBlobStore();
    const vfs = new LinuxVfsEngine({ workspaceId: "cas-test", sql, blobs });

    await vfs.writeFile("/small.txt", "fits inline in sqlite");
    expect(blobs.puts).toBe(0);
    expect(vfs.stat("/small.txt").storage).toBe("inline");

    const large = seededBytes(256 * 1024, 99);
    const st1 = await vfs.writeFile("/a.bin", large);
    expect(st1.storage).toBe("cas");
    const putsAfterFirst = blobs.puts;
    const bytesAfterFirst = blobs.totalBytes();

    // Writing identical content to another path uploads 0 new blobs!
    await vfs.writeFile("/b.bin", large);
    expect(blobs.puts).toBe(putsAfterFirst);
    expect(blobs.totalBytes()).toBe(bytesAfterFirst);

    // Byte-range pread across chunk boundaries returns exact bytes
    const slice = await vfs.pread("/a.bin", 70_000, 50_000);
    expect(slice).toEqual(large.subarray(70_000, 120_000));

    const stats = vfs.statfs("main");
    expect(stats.logicalBytes).toBe(2 * large.byteLength + 21);
    expect(stats.physicalCasBytes).toBe(large.byteLength);
    expect(stats.dedupSavingsPct).toBeGreaterThan(45);
  });

  it("respects GC grace period and preserves blobs referenced by snapshots", async () => {
    let clock = 1_000_000;
    const db = new DatabaseSync(":memory:");
    const sql = new NodeSqliteAdapter(db);
    const blobs = new MemoryBlobStore();
    const vfs = new LinuxVfsEngine({ workspaceId: "gc-test", sql, blobs, now: () => clock });

    const payload = seededBytes(128 * 1024, 7);
    await vfs.writeFile("/snap-protected.bin", payload);
    vfs.snapshot("v1");
    await vfs.writeFile("/temp.bin", seededBytes(128 * 1024, 8));
    vfs.unlink("/temp.bin");

    // Within grace period -> skipped
    const g1 = await vfs.gc({ gracePeriodMs: 60_000 });
    expect(g1.deletedBlobs).toBe(0);
    expect(g1.skippedGraceBlobs).toBeGreaterThan(0);

    // After grace period -> temp.bin blobs reclaimed, snap-protected.bin preserved even if unlinked on main!
    vfs.unlink("/snap-protected.bin");
    clock += 120_000;
    const g2 = await vfs.gc({ gracePeriodMs: 60_000 });
    expect(g2.deletedBlobs).toBeGreaterThan(0);
    expect(g2.liveBlobs).toBeGreaterThan(0);

    // Restoring v1 still reads every byte intact!
    vfs.restore("v1");
    expect(await vfs.readFile("/snap-protected.bin")).toEqual(payload);
  });
});

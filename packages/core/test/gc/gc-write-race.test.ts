import { describe, expect, it } from "vitest";
import { MemoryBlobStore } from "../../src/index.ts";
import { createTestEngine, deferred, hookedBlobStore, seededBytes } from "../support/engine.ts";

// ISS-02: gc decided what was garbage, then awaited object deletes one by one. A write
// that reused existing chunks, or committed while gc was mid-sweep, could end up
// pointing at chunks gc deleted a moment later.

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe("gc and concurrent writes (ISS-02)", () => {
  it("a write that reuses chunks while gc is deleting them still reads back intact", async () => {
    const inner = new MemoryBlobStore();
    const gate = deferred();
    let paused = false;
    const blobs = hookedBlobStore(inner, {
      async beforeDelete() {
        if (!paused) {
          paused = true;
          await gate.promise;
        }
      },
    });
    const { vfs, clock } = createTestEngine({ blobs });
    const content = seededBytes(96 * 1024, 21);

    // Same bytes as an old, deleted file: every chunk is "garbage" by the time gc runs.
    await vfs.writeFile("/old.bin", content);
    vfs.unlink("/old.bin");
    clock.advance(10 * 60_000);

    const gc = vfs.gc({ gracePeriodMs: 0 });
    const write = vfs.writeFile("/new.bin", content);
    await tick();
    gate.resolve();
    await Promise.all([gc, write]);

    expect(await vfs.readFile("/new.bin")).toEqual(content);
    // gc after the fact must not touch it either.
    clock.advance(10 * 60_000);
    await vfs.gc({ gracePeriodMs: 0 });
    expect(await vfs.readFile("/new.bin")).toEqual(content);
  });

  it("gc skips chunks a write in progress has claimed", async () => {
    const inner = new MemoryBlobStore();
    const putGate = deferred();
    let holdPuts = false;
    const blobs = hookedBlobStore(inner, {
      async beforePut() {
        if (holdPuts) await putGate.promise;
      },
    });
    const { vfs, clock } = createTestEngine({ blobs });
    const shared = seededBytes(96 * 1024, 22);
    await vfs.writeFile("/old.bin", shared);
    vfs.unlink("/old.bin");
    clock.advance(10 * 60_000);

    // New file = the old bytes plus a new tail, so the write reuses old chunks
    // and has to upload at least one new one (where we pause it).
    const tail = seededBytes(64 * 1024, 23);
    const next = new Uint8Array(shared.byteLength + tail.byteLength);
    next.set(shared, 0);
    next.set(tail, shared.byteLength);

    holdPuts = true;
    const write = vfs.writeFile("/new.bin", next);
    await tick();
    const report = await vfs.gc({ gracePeriodMs: 0 });
    holdPuts = false;
    putGate.resolve();
    await write;

    // Only the old file's last chunk (cut at its old end of file) is real garbage;
    // every chunk the new file reuses must have survived.
    expect(report.deletedBlobs).toBeLessThanOrEqual(1);
    expect(await vfs.readFile("/new.bin")).toEqual(next);
  });

  it("manifests a write commits during gc are not swept", async () => {
    const inner = new MemoryBlobStore();
    const gate = deferred();
    let paused = false;
    const blobs = hookedBlobStore(inner, {
      async beforeDelete() {
        if (!paused) {
          paused = true;
          await gate.promise;
        }
      },
    });
    const { vfs, clock, db } = createTestEngine({ blobs });
    await vfs.writeFile("/garbage.bin", seededBytes(64 * 1024, 24));
    vfs.unlink("/garbage.bin");
    clock.advance(10 * 60_000);

    const gc = vfs.gc({ gracePeriodMs: 0 });
    const fresh = seededBytes(64 * 1024, 25);
    const st = await vfs.writeFile("/fresh.bin", fresh);
    gate.resolve();
    await gc;

    const rows = db.prepare("SELECT COUNT(*) AS n FROM file_manifests WHERE content_hash = ?").get(st.contentHash) as {
      n: number;
    };
    expect(rows.n).toBeGreaterThan(0);
    expect(await vfs.readFile("/fresh.bin")).toEqual(fresh);
  });

  it("a failed object delete keeps the blob registered so the next gc retries it", async () => {
    const inner = new MemoryBlobStore();
    let fail = true;
    const blobs = hookedBlobStore(inner, {
      beforeDelete() {
        if (fail) throw new Error("simulated R2 outage");
      },
    });
    const { vfs, clock, db } = createTestEngine({ blobs });
    await vfs.writeFile("/g.bin", seededBytes(64 * 1024, 26));
    vfs.unlink("/g.bin");
    clock.advance(10 * 60_000);
    const before = (db.prepare("SELECT COUNT(*) AS n FROM blobs").get() as { n: number }).n;

    await expect(vfs.gc({ gracePeriodMs: 0 })).rejects.toThrow("simulated R2 outage");
    expect((db.prepare("SELECT COUNT(*) AS n FROM blobs").get() as { n: number }).n).toBe(before);

    fail = false;
    const report = await vfs.gc({ gracePeriodMs: 0 });
    expect(report.deletedBlobs).toBe(before);
    expect(inner.objects.size).toBe(0);
  });
});

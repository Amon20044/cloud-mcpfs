import { describe, expect, it } from "vitest";
import { MemoryBlobStore, PosixError } from "../../src/index.ts";
import { createTestEngine, deferred, hookedBlobStore } from "../support/engine.ts";

/**
 * appendFile, pwrite, truncate, prepend and the edit tools read a file, change it and write it
 * back. Without a version check on that write, a write that lands in between is silently lost.
 */

const SMALL_INLINE = { inlineThresholdBytes: 16 };

/** Two engines on one database and bucket, like two processes, where `a` pauses on its next chunk read. */
function twoEngines() {
  const shared = new MemoryBlobStore();
  const a0 = createTestEngine({ blobs: shared, config: SMALL_INLINE });
  let gate: { promise: Promise<void> } | null = null;
  const readStarted = deferred();
  const paused = hookedBlobStore(shared, {
    async beforeGet() {
      if (!gate) return;
      const g = gate;
      gate = null;
      readStarted.resolve();
      await g.promise;
    },
  });
  const a = createTestEngine({ db: a0.db, blobs: paused, config: SMALL_INLINE });
  const b = createTestEngine({ db: a0.db, blobs: shared, config: SMALL_INLINE });
  return {
    a: a.vfs,
    b: b.vfs,
    /** The next chunk read on `a` waits until the returned release() is called. */
    pauseNextRead() {
      const release = deferred();
      gate = { promise: release.promise };
      return { readStarted: readStarted.promise, release: () => release.resolve() };
    },
  };
}

const ORIGINAL = "original content that is chunked\n";

describe("read-modify-write never loses a concurrent write", () => {
  it("concurrent appends through one engine all land", async () => {
    const { vfs } = createTestEngine();
    const lines = Array.from({ length: 25 }, (_, i) => `line ${i}\n`);
    await Promise.all(lines.map((l) => vfs.appendFile("/log.txt", l)));
    const text = await vfs.readText("/log.txt");
    expect(text.split("\n").filter(Boolean).sort()).toEqual(lines.map((l) => l.trim()).sort());
  });

  it("concurrent appends from two engines on one database all land", async () => {
    const shared = new MemoryBlobStore();
    const a = createTestEngine({ blobs: shared });
    const b = createTestEngine({ db: a.db, blobs: shared });
    const work = Array.from({ length: 10 }, (_, i) => [
      a.vfs.appendFile("/log.txt", `a${i}\n`),
      b.vfs.appendFile("/log.txt", `b${i}\n`),
    ]).flat();
    await Promise.all(work);
    const got = (await a.vfs.readText("/log.txt")).split("\n").filter(Boolean).sort();
    expect(got).toHaveLength(20);
    expect(new Set(got).size).toBe(20);
  });

  it("an append re-applies itself on top of a write that landed after its read", async () => {
    const { a, b, pauseNextRead } = twoEngines();
    await b.writeFile("/f.txt", ORIGINAL);
    const pause = pauseNextRead();
    const appending = a.appendFile("/f.txt", "appended\n");
    await pause.readStarted;
    await b.writeFile("/f.txt", "rewritten by b, long enough to chunk\n");
    pause.release();
    await appending;
    expect(await b.readText("/f.txt")).toBe("rewritten by b, long enough to chunk\nappended\n");
  });

  it("pwrite and truncate re-apply too", async () => {
    const { a, b, pauseNextRead } = twoEngines();
    await b.writeFile("/f.txt", ORIGINAL);
    let pause = pauseNextRead();
    const writing = a.pwrite("/f.txt", new TextEncoder().encode("XY"), 0);
    await pause.readStarted;
    await b.writeFile("/f.txt", "0123456789abcdefghijklmnop\n");
    pause.release();
    await writing;
    expect(await b.readText("/f.txt")).toBe("XY23456789abcdefghijklmnop\n");

    pause = pauseNextRead();
    const truncating = a.truncate("/f.txt", 4);
    await pause.readStarted;
    await b.writeFile("/f.txt", "ABCDEFGHIJKLMNOPQRSTUVWXYZ\n");
    pause.release();
    await truncating;
    expect(await b.readText("/f.txt")).toBe("ABCD");
  });

  it("prepend re-applies instead of failing with EAGAIN", async () => {
    const { a, b, pauseNextRead } = twoEngines();
    await b.writeFile("/f.txt", ORIGINAL);
    const pause = pauseNextRead();
    const prepending = a.prepend("/f.txt", "header\n");
    await pause.readStarted;
    await b.writeFile("/f.txt", "body rewritten by b, long enough\n");
    pause.release();
    await prepending;
    expect(await b.readText("/f.txt")).toBe("header\nbody rewritten by b, long enough\n");
  });

  it("replaceInFiles keeps a write that landed after its read", async () => {
    const { a, b, pauseNextRead } = twoEngines();
    await b.writeFile("/f.txt", "todo: one, plus enough text to chunk\n");
    const pause = pauseNextRead();
    const replacing = a.replaceInFiles("todo", "done");
    await pause.readStarted;
    await b.writeFile("/f.txt", "todo: one\ntodo: two added by b\n");
    pause.release();
    const res = await replacing;
    expect(await b.readText("/f.txt")).toBe("done: one\ndone: two added by b\n");
    expect(res.totalReplacements).toBe(2);
  });

  it("a line edit fails with EAGAIN instead of editing lines the caller never saw", async () => {
    const { a, b, pauseNextRead } = twoEngines();
    await b.writeFile("/f.txt", "line one of the file\nline two\nline three\n");
    const pause = pauseNextRead();
    const editing = a.editLines("/f.txt", { startLine: 2, endLine: 2, replacement: "edited" });
    await pause.readStarted;
    await b.writeFile("/f.txt", "inserted by b at the top\nline one of the file\nline two\nline three\n");
    pause.release();
    await expect(editing).rejects.toMatchObject({ code: "EAGAIN" });
    expect(await b.readText("/f.txt")).toBe("inserted by b at the top\nline one of the file\nline two\nline three\n");
  });

  it("an explicit expectedVersion gets one attempt, for appends too", async () => {
    const { vfs } = createTestEngine();
    const st = await vfs.writeFile("/f.txt", "a");
    await vfs.writeFile("/f.txt", "b");
    await expect(vfs.appendFile("/f.txt", "c", { expectedVersion: st.version })).rejects.toBeInstanceOf(PosixError);
    expect(await vfs.readText("/f.txt")).toBe("b");
    const ok = await vfs.appendFile("/f.txt", "c", { expectedVersion: st.version + 1 });
    expect(ok.version).toBe(st.version + 2);
    expect(await vfs.readText("/f.txt")).toBe("bc");
  });

  it("edits through one engine run one after another instead of failing each other", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/f.txt", "alpha beta gamma");
    const results = await Promise.allSettled([
      vfs.editFile("/f.txt", "alpha", "ALPHA"),
      vfs.editFile("/f.txt", "beta", "BETA"),
      vfs.editFile("/f.txt", "gamma", "GAMMA"),
    ]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(await vfs.readText("/f.txt")).toBe("ALPHA BETA GAMMA");
  });

  it("editFile inserts the new text literally, even with $ patterns in it", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/price.txt", "cost: PRICE");
    await vfs.editFile("/price.txt", "PRICE", "$& and $$5");
    expect(await vfs.readText("/price.txt")).toBe("cost: $& and $$5");
  });

  it("truncate of a missing file still fails with ENOENT and append still creates", async () => {
    const { vfs } = createTestEngine();
    await expect(vfs.truncate("/nope.txt", 0)).rejects.toMatchObject({ code: "ENOENT" });
    await vfs.appendFile("/new.txt", "hi");
    expect(await vfs.readText("/new.txt")).toBe("hi");
  });

  it("an idempotency key makes a retried append apply once", async () => {
    const { vfs } = createTestEngine();
    await vfs.appendFile("/log.txt", "one\n", { idempotencyKey: "k1" });
    await vfs.appendFile("/log.txt", "one\n", { idempotencyKey: "k1" });
    expect(await vfs.readText("/log.txt")).toBe("one\n");
  });
});

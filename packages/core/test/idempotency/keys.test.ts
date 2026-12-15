import { describe, expect, it } from "vitest";
import { MemoryBlobStore, PosixError } from "../../src/index.ts";
import { createTestEngine, deferred, hookedBlobStore } from "../support/engine.ts";

/**
 * An idempotency key promises that a retried call changes nothing the second time. That only
 * holds if the key is tied to the request it was made for, recorded in the same commit as the
 * change, and forgotten exactly when the change is undone.
 */

const enc = (s: string) => new TextEncoder().encode(s);
const SMALL_INLINE = { inlineThresholdBytes: 16 };
const CHUNKED = "original content that is chunked\n";

function expectEexist(err: unknown, pattern: RegExp) {
  expect(err).toBeInstanceOf(PosixError);
  expect((err as PosixError).code).toBe("EEXIST");
  expect((err as PosixError).message).toMatch(pattern);
}

describe("idempotency keys", () => {
  it("refuses a key reused for a write with different content instead of replaying it", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/a.txt", "first", { idempotencyKey: "k" });
    const err = await vfs.writeFile("/a.txt", "second", { idempotencyKey: "k" }).catch((e: unknown) => e);
    expectEexist(err, /different writeFile request/);
    expect(await vfs.readText("/a.txt")).toBe("first");
  });

  it("refuses a key reused for an edit with a different replacement", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/a.txt", "x = 1\n");
    await vfs.editFile("/a.txt", "x = 1", "x = 2", { idempotencyKey: "e" });
    const err = await vfs.editFile("/a.txt", "x = 1", "x = 3", { idempotencyKey: "e" }).catch((e: unknown) => e);
    expectEexist(err, /different editFile request/);
    expect(await vfs.readText("/a.txt")).toBe("x = 2\n");
  });

  it("treats a string and its UTF-8 bytes as the same request", async () => {
    const { vfs } = createTestEngine();
    const first = await vfs.writeFile("/a.txt", "same", { idempotencyKey: "k" });
    const again = await vfs.writeFile("/a.txt", enc("same"), { idempotencyKey: "k" });
    expect(again).toEqual(first);
  });

  it("applies concurrent calls with one key once, on one engine", async () => {
    const { vfs } = createTestEngine();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => vfs.appendFile("/log.txt", "once\n", { idempotencyKey: "a" })),
    );
    expect(await vfs.readText("/log.txt")).toBe("once\n");
    expect(new Set(results.map((r) => r.version))).toEqual(new Set([results[0]!.version]));
  });

  it("applies a key once when two engines race with it", async () => {
    const shared = new MemoryBlobStore();
    const a0 = createTestEngine({ blobs: shared, config: SMALL_INLINE });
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
    const a = createTestEngine({ db: a0.db, blobs: paused, config: SMALL_INLINE }).vfs;
    const b = createTestEngine({ db: a0.db, blobs: shared, config: SMALL_INLINE }).vfs;

    await b.writeFile("/f.txt", CHUNKED);
    const release = deferred();
    gate = release.promise;
    // `a` checks the key, then stops while reading the file.
    const fromA = a.appendFile("/f.txt", "appended\n", { idempotencyKey: "race" });
    await readStarted.promise;
    // `b` makes the same call with the same key and finishes first.
    const fromB = await b.appendFile("/f.txt", "appended\n", { idempotencyKey: "race" });
    release.resolve();

    expect(await fromA).toEqual(fromB);
    expect(await a.readText("/f.txt")).toBe(`${CHUNKED}appended\n`);
  });

  it("forgets a key made after a snapshot when the snapshot is restored, even within the same millisecond", async () => {
    const { vfs } = createTestEngine(); // the test clock does not move
    await vfs.writeFile("/a.txt", "v1");
    vfs.snapshot("s1");
    await vfs.writeFile("/a.txt", "agent edit", { idempotencyKey: "edit-1" });
    vfs.restore("s1");
    expect(await vfs.readText("/a.txt")).toBe("v1");

    await vfs.writeFile("/a.txt", "agent edit", { idempotencyKey: "edit-1" });
    expect(await vfs.readText("/a.txt")).toBe("agent edit");
  });

  it("keeps a key made before a snapshot when the snapshot is restored", async () => {
    const { vfs } = createTestEngine();
    const first = await vfs.writeFile("/a.txt", "kept", { idempotencyKey: "before" });
    vfs.snapshot("s1");
    await vfs.writeFile("/a.txt", "later");
    vfs.restore("s1");

    expect(await vfs.writeFile("/a.txt", "kept", { idempotencyKey: "before" })).toEqual(first);
  });

  it("does not replay a result from a deleted branch on a new branch with the same name", async () => {
    const { vfs } = createTestEngine();
    vfs.fork("main", "tmp");
    await vfs.writeFile("/t.txt", "on tmp", { branch: "tmp", idempotencyKey: "t" });
    vfs.deleteBranch("tmp");
    vfs.fork("main", "tmp");

    await vfs.writeFile("/t.txt", "on tmp", { branch: "tmp", idempotencyKey: "t" });
    expect(await vfs.readText("/t.txt", { branch: "tmp" })).toBe("on tmp");
  });

  it("records the key in the same commit as the write", async () => {
    const { vfs, db } = createTestEngine();
    const st = await vfs.writeFile("/a.txt", "x", { idempotencyKey: "k" });
    const row = db.prepare("SELECT op, path, seq, request_hash FROM idempotency_keys WHERE key = 'k'").get() as {
      op: string;
      path: string;
      seq: number;
      request_hash: string;
    };
    const head = db.prepare("SELECT head_seq FROM branches WHERE name = 'main'").get() as { head_seq: number };
    expect(row).toMatchObject({ op: "writeFile", path: "/a.txt", seq: head.head_seq });
    expect(row.request_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(st.version).toBe(1);
  });

  it("does not record the key when the write fails, so a retry can still run", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/a.txt", "v1");
    const err = await vfs.writeFile("/a.txt", "v2", { expectedVersion: 9, idempotencyKey: "k" }).catch((e: unknown) => e);
    expect((err as PosixError).code).toBe("EAGAIN");
    await vfs.writeFile("/a.txt", "v2", { expectedVersion: 1, idempotencyKey: "k" });
    expect(await vfs.readText("/a.txt")).toBe("v2");
  });

  it("replays a key with no request hash, written before schema version 3", async () => {
    const { vfs, db } = createTestEngine();
    const st = await vfs.writeFile("/a.txt", "old");
    db.prepare(
      `INSERT INTO idempotency_keys (key, op, branch, path, result_json, created_at, request_hash, seq)
       VALUES ('legacy', 'writeFile', 'main', '/a.txt', ?, 0, NULL, NULL)`,
    ).run(JSON.stringify(st));
    expect(await vfs.writeFile("/a.txt", "anything", { idempotencyKey: "legacy" })).toEqual(st);
    expect(await vfs.readText("/a.txt")).toBe("old");
  });
});

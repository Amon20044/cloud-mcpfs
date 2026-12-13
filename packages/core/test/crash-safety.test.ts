import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter, type BlobPutOptions, type BlobStore } from "../src/index.ts";

describe("Crash safety, blob-first write ordering & retry idempotency", () => {
  it("never leaves dangling metadata if R2 upload fails partway through", async () => {
    const db = new DatabaseSync(":memory:");
    const sql = new NodeSqliteAdapter(db);
    const underlying = new MemoryBlobStore();
    let failOnPut = 2;

    const flakyBlobs: BlobStore = {
      get: (k) => underlying.get(k),
      head: (k) => underlying.head(k),
      delete: (k) => underlying.delete(k),
      async put(k, d, o?: BlobPutOptions) {
        if (--failOnPut === 0) throw new Error("Simulated R2 network drop");
        return underlying.put(k, d, o);
      },
    };

    const vfs = new LinuxVfsEngine({ workspaceId: "crash-test", sql, blobs: flakyBlobs });
    const big = new Uint8Array(512 * 1024);
    let seed = 0x12345678;
    for (let i = 0; i < big.length; i++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      big[i] = seed & 0xff;
    }

    await expect(vfs.writeFile("/large.bin", big)).rejects.toThrow("Simulated R2 network drop");

    // Metadata MUST remain completely clean (ENOENT, zero dangling inode!)
    expect(() => vfs.stat("/large.bin")).toThrowError(/ENOENT/);

    // Retrying the exact same write succeeds idempotently (reuses chunk 1 with conditional put)
    const st = await vfs.writeFile("/large.bin", big);
    expect(st.size).toBe(big.byteLength);
    expect(await vfs.readFile("/large.bin")).toEqual(big);
  });

  it("keeps live WatchEvent notifications accurate across mutations", async () => {
    const events: string[] = [];
    const db = new DatabaseSync(":memory:");
    const vfs = new LinuxVfsEngine({
      workspaceId: "watch-test",
      sql: new NodeSqliteAdapter(db),
      blobs: new MemoryBlobStore(),
      onWatch: (e) => events.push(`${e.event}:${e.branch}:${e.path}`),
    });

    await vfs.writeFile("/a.txt", "1");
    await vfs.writeFile("/a.txt", "2");
    vfs.rename("/a.txt", "/b.txt");
    vfs.fork("main", "dev");
    vfs.snapshot("s1", { branch: "dev" });
    vfs.unlink("/b.txt");

    expect(events).toEqual([
      "CREATE:main:/a.txt",
      "MODIFY:main:/a.txt",
      "RENAME:main:/a.txt",
      "FORK:dev:/",
      "SNAPSHOT:dev:/",
      "DELETE:main:/b.txt",
    ]);
  });
});

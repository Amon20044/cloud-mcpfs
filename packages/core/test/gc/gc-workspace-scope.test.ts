import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { MemoryBlobStore, parseBlobScope, resolveMcpfsConfig, type PartialMcpfsConfig } from "../../src/index.ts";
import { createTestEngine, seededBytes } from "../support/engine.ts";

// ISS-04: every workspace of a tenant stored chunks under one tenant-wide key, but each
// workspace's gc only knows its own files. gc in workspace A deleted chunks that
// workspace B still used, and B's file came back broken.

const SIZE = 96 * 1024; // above the inline threshold, so the file is chunked into the bucket

/** A second engine on the same database starts with a cold chunk cache, like a restart. */
function reopen(db: DatabaseSync, blobs: MemoryBlobStore, workspaceId: string, config?: PartialMcpfsConfig) {
  return createTestEngine({ db, blobs, workspaceId, tenantId: "acme", config }).vfs;
}

describe("gc with several workspaces on one bucket (ISS-04)", () => {
  it("gc in one workspace does not break another workspace's identical file", async () => {
    const blobs = new MemoryBlobStore();
    const content = seededBytes(SIZE, 41);
    const a = createTestEngine({ blobs, workspaceId: "alpha", tenantId: "acme" });
    const b = createTestEngine({ blobs, workspaceId: "beta", tenantId: "acme" });

    await a.vfs.writeFile("/report.bin", content);
    await b.vfs.writeFile("/report.bin", content);

    a.vfs.unlink("/report.bin");
    a.clock.advance(10 * 60_000);
    const report = await a.vfs.gc({ gracePeriodMs: 0 });
    expect(report.deletedBlobs).toBeGreaterThan(0);

    expect(await reopen(b.db, blobs, "beta").readFile("/report.bin")).toEqual(content);
  });

  it("stores chunks under the workspace's own prefix", async () => {
    const blobs = new MemoryBlobStore();
    const a = createTestEngine({ blobs, workspaceId: "alpha", tenantId: "acme" });
    await a.vfs.writeFile("/f.bin", seededBytes(SIZE, 42));

    const keys = [...blobs.objects.keys()];
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(key.startsWith("tenants/acme/ws/alpha/blobs/")).toBe(true);
  });

  it("workspace ids cannot escape or alias another workspace's prefix", async () => {
    const blobs = new MemoryBlobStore();
    for (const ws of ["a/b", "a%2Fb", "..", "."]) {
      const e = createTestEngine({ blobs, workspaceId: ws, tenantId: "acme" });
      await e.vfs.writeFile("/f.bin", seededBytes(SIZE, 43));
    }
    const prefixes = new Set([...blobs.objects.keys()].map((k) => k.slice(0, k.lastIndexOf("/blobs/"))));
    expect(prefixes).toEqual(
      new Set(["tenants/acme/ws/a%2Fb", "tenants/acme/ws/a%252Fb", "tenants/acme/ws/%2E%2E", "tenants/acme/ws/%2E"]),
    );
  });

  it("chunks stored under the old tenant-wide key stay readable and are never deleted", async () => {
    const blobs = new MemoryBlobStore();
    const db = new DatabaseSync(":memory:");
    const keep = seededBytes(SIZE, 44);
    const drop = seededBytes(SIZE, 45);

    // Written by a deployment that used the old layout.
    const legacy = createTestEngine({ db, blobs, workspaceId: "alpha", tenantId: "acme", config: { blobScope: "tenant" } });
    await legacy.vfs.writeFile("/keep.bin", keep);
    await legacy.vfs.writeFile("/drop.bin", drop);
    const legacyKeys = [...blobs.objects.keys()];
    for (const key of legacyKeys) expect(key.startsWith("tenants/acme/blobs/")).toBe(true);

    // Same database after upgrading to the default (workspace) layout.
    const upgraded = createTestEngine({ db, blobs, workspaceId: "alpha", tenantId: "acme" });
    expect(await upgraded.vfs.readFile("/keep.bin")).toEqual(keep);

    upgraded.vfs.unlink("/drop.bin");
    upgraded.clock.advance(10 * 60_000);
    const report = await upgraded.vfs.gc({ gracePeriodMs: 0 });
    expect(report.deletedBlobs).toBe(0);
    expect(report.releasedSharedBlobs).toBeGreaterThan(0);
    // Another workspace may still use the shared objects, so they all stay.
    for (const key of legacyKeys) expect(blobs.objects.has(key)).toBe(true);
    expect(await reopen(db, blobs, "alpha").readFile("/keep.bin")).toEqual(keep);

    // Writing the released bytes again stores them under the workspace's own prefix.
    await upgraded.vfs.writeFile("/again.bin", drop);
    expect(await reopen(db, blobs, "alpha").readFile("/again.bin")).toEqual(drop);
    expect([...blobs.objects.keys()].some((k) => k.startsWith("tenants/acme/ws/alpha/blobs/"))).toBe(true);
  });

  it('blobScope "tenant" shares chunks across workspaces and gc never deletes them', async () => {
    const blobs = new MemoryBlobStore();
    const content = seededBytes(SIZE, 46);
    const config = { blobScope: "tenant" as const };
    const a = createTestEngine({ blobs, workspaceId: "alpha", tenantId: "acme", config });
    const b = createTestEngine({ blobs, workspaceId: "beta", tenantId: "acme", config });
    await a.vfs.writeFile("/x.bin", content);
    const objectsAfterA = blobs.objects.size;
    await b.vfs.writeFile("/x.bin", content);
    expect(blobs.objects.size).toBe(objectsAfterA); // deduplicated across workspaces

    a.vfs.unlink("/x.bin");
    a.clock.advance(10 * 60_000);
    const report = await a.vfs.gc({ gracePeriodMs: 0 });
    expect(report.deletedBlobs).toBe(0);
    expect(report.releasedSharedBlobs).toBe(objectsAfterA);
    expect(await reopen(b.db, blobs, "beta", config).readFile("/x.bin")).toEqual(content);
  });

  it("rejects an unknown blob scope instead of guessing", () => {
    expect(parseBlobScope(undefined)).toBe("workspace");
    expect(parseBlobScope("")).toBe("workspace");
    expect(parseBlobScope("tenant")).toBe("tenant");
    expect(() => parseBlobScope("global")).toThrow(RangeError);
    expect(() => resolveMcpfsConfig({ blobScope: "shared" as never })).toThrow(RangeError);
  });
});

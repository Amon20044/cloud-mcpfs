import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  LinuxVfsEngine,
  MemoryBlobStore,
  NodeSqliteAdapter,
  SCHEMA_VERSION,
  SchemaMigrationError,
  schemaVersionOf,
} from "../../src/index.ts";
import { createClock, createTestEngine, seededBytes } from "../support/engine.ts";
import { SCHEMA_V1_SQL } from "./fixtures/schema-v1.ts";

/** Tables whose rows a version 1 database carries over, parents first. */
const DATA_TABLES = [
  "workspace_meta",
  "branches",
  "inode_revs",
  "dentry_revs",
  "file_manifests",
  "blobs",
  "snapshots",
  "locks",
  "audit_log",
  "idempotency_keys",
  "xattrs",
  "trash_entries",
];

type Row = Record<string, unknown>;

function rows(db: DatabaseSync, table: string): Row[] {
  return db.prepare(`SELECT * FROM ${table}`).all() as Row[];
}

function insertRows(db: DatabaseSync, table: string, list: Row[]): void {
  for (const r of list) {
    const cols = Object.keys(r);
    db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(
      ...(Object.values(r) as never[]),
    );
  }
}

function indexNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'").all() as { name: string }[])
    .map((r) => r.name)
    .sort();
}

function tableNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
}

function openEngine(db: DatabaseSync, blobs: MemoryBlobStore) {
  const clock = createClock(1_800_000_000_000);
  return new LinuxVfsEngine({ workspaceId: "test-ws", sql: new NodeSqliteAdapter(db), blobs, now: clock.now });
}

/**
 * Builds a database exactly as a pre-versioning build left it: the frozen v1 schema, filled
 * with rows a real engine wrote (inline and chunked files, xattrs, a snapshot, a fork, a
 * lock, trash), plus the leftovers ISS-18 used to leave behind after deleteBranch.
 */
async function legacyDatabase() {
  const src = createTestEngine();
  const { vfs } = src;
  const big = seededBytes(200_000, 7);
  for (const dir of ["/notes", "/data", "/tmp"]) vfs.mkdir(dir, { recursive: true });
  await vfs.writeFile("/notes/small.md", "hello from v1");
  await vfs.writeFile("/data/big.bin", big);
  vfs.setXattr("/notes/small.md", "user.tag", "keep");
  vfs.snapshot("before-fork");
  vfs.fork("main", "feature");
  await vfs.writeFile("/notes/feature.md", "only on feature", { branch: "feature" });
  vfs.flock("/notes/small.md", "exclusive", { ttlMs: 60_000 });
  await vfs.writeFile("/tmp/old.txt", "trash me");
  vfs.trash("/tmp/old.txt");
  vfs.fork("main", "scratch");
  vfs.deleteBranch("scratch");

  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA_V1_SQL);
  for (const t of DATA_TABLES) {
    const list = rows(src.db, t).filter((r) => !(t === "workspace_meta" && r.key === "schema_version"));
    insertRows(db, t, list);
  }
  const maxBranch = Number((src.db.prepare("SELECT MAX(id) AS m FROM branches").get() as { m: number }).m);
  // AUTOINCREMENT remembers the deleted "scratch" branch.
  db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'branches'").run(maxBranch + 1);
  // Rows a deleted branch left behind before ISS-18 was fixed.
  const ghost = maxBranch + 1;
  db.prepare("INSERT INTO xattrs (branch_id, ino, name, seq, value, deleted) VALUES (?, 5, 'user.ghost', 900, 'x', 0)").run(ghost);
  db.prepare(
    `INSERT INTO trash_entries (id, branch_id, original_path, parent_ino, name, child_ino, deleted_at, deleted_by)
     VALUES ('ghost-trash', ?, '/ghost', 1, 'ghost', 9, 1, 'agent')`,
  ).run(ghost);
  return { db, blobs: src.memoryBlobs!, big, ghost };
}

describe("schema versions and migrations", () => {
  it("creates a new database at the current version with constraints and foreign keys", () => {
    const { vfs, db } = createTestEngine();
    expect(SCHEMA_VERSION).toBe(4);
    expect(vfs.schemaMigration).toEqual({ from: 0, to: 4, applied: [], droppedOrphans: {} });
    expect(schemaVersionOf(new NodeSqliteAdapter(db))).toBe(4);

    const fk = db.prepare("SELECT \"table\", on_delete FROM pragma_foreign_key_list('inode_revs')").all();
    expect(fk).toEqual([{ table: "branches", on_delete: "CASCADE" }]);
    expect(indexNames(db)).toEqual(["idx_file_manifests_chunk", "idx_idempotency_keys_branch", "idx_merges_pair", "idx_trash_branch"]);
  });

  it.each([
    ["an unknown storage kind", "INSERT INTO inode_revs (branch_id, ino, seq, mode, storage, atime_ms, mtime_ms, ctime_ms) VALUES (1, 9, 50, 33188, 'bogus', 0, 0, 0)"],
    ["a negative size", "INSERT INTO inode_revs (branch_id, ino, seq, mode, size, atime_ms, mtime_ms, ctime_ms) VALUES (1, 9, 50, 33188, -1, 0, 0, 0)"],
    ["a chunked file with no content hash", "INSERT INTO inode_revs (branch_id, ino, seq, mode, storage, atime_ms, mtime_ms, ctime_ms) VALUES (1, 9, 50, 33188, 'cas', 0, 0, 0)"],
    ["an inode on a branch that does not exist", "INSERT INTO inode_revs (branch_id, ino, seq, mode, atime_ms, mtime_ms, ctime_ms) VALUES (77, 9, 50, 33188, 0, 0, 0)"],
    ["a live directory entry with no child", "INSERT INTO dentry_revs (branch_id, parent_ino, name, seq, child_ino, deleted) VALUES (1, 1, 'x', 50, NULL, 0)"],
    ["a directory entry name with a slash", "INSERT INTO dentry_revs (branch_id, parent_ino, name, seq, child_ino) VALUES (1, 1, 'a/b', 50, 9)"],
    ["a deleted flag other than 0 or 1", "INSERT INTO xattrs (branch_id, ino, name, seq, value, deleted) VALUES (1, 1, 'user.a', 50, 'v', 2)"],
    ["a live xattr with no value", "INSERT INTO xattrs (branch_id, ino, name, seq, value, deleted) VALUES (1, 1, 'user.a', 50, NULL, 0)"],
    ["an unknown lock mode", "INSERT INTO locks (branch_id, path, holder, mode, expires_at) VALUES (1, '/a', 'me', 'sometimes', 0)"],
    ["an empty chunk", "INSERT INTO file_manifests (content_hash, ord, chunk_hash, offset_bytes, length_bytes) VALUES ('h', 0, 'c', 0, 0)"],
    ["a branch whose head is behind its base", "INSERT INTO branches (name, parent_id, base_seq, head_seq, created_at, created_by) VALUES ('bad', 1, 10, 5, 0, 'me')"],
    ["a snapshot of a missing branch", "INSERT INTO snapshots (name, branch_id, seq, created_at, created_by) VALUES ('s', 77, 1, 0, 'me')"],
    ["a merge of a branch into itself", "INSERT INTO merges (source_branch_id, target_branch_id, source_seq, target_seq, created_at, created_by) VALUES (1, 1, 1, 1, 0, 'me')"],
  ])("rejects %s", (_label, statement) => {
    const { db } = createTestEngine();
    expect(() => db.exec(statement)).toThrow(/constraint failed/i);
  });

  it("upgrades a version 1 database in place and keeps every file, xattr, snapshot and fork", async () => {
    const { db, blobs, big, ghost } = await legacyDatabase();
    expect(schemaVersionOf(new NodeSqliteAdapter(db))).toBe(1);

    const vfs = openEngine(db, blobs);
    expect(vfs.schemaMigration).toEqual({
      from: 1,
      to: 4,
      applied: [
        "0002_constraints_foreign_keys_drop_duplicate_indexes",
        "0003_idempotency_request_hash_and_seq",
        "0004_merge_history",
      ],
      droppedOrphans: { xattrs: 1, trash_entries: 1 },
    });

    expect(new TextDecoder().decode(await vfs.readFile("/notes/small.md"))).toBe("hello from v1");
    expect(await vfs.readFile("/data/big.bin")).toEqual(big);
    expect(vfs.getXattr("/notes/small.md", "user.tag")).toBe("keep");
    expect(new TextDecoder().decode(await vfs.readFile("/notes/feature.md", { branch: "feature" }))).toBe("only on feature");
    expect(vfs.listSnapshots().map((s) => s.name)).toEqual(["before-fork"]);
    expect(vfs.listTrash().map((t) => t.originalPath)).toEqual(["/tmp/old.txt"]);

    expect(tableNames(db).filter((t) => t.endsWith("__v1"))).toEqual([]);
    expect(indexNames(db)).toEqual(["idx_file_manifests_chunk", "idx_idempotency_keys_branch", "idx_merges_pair", "idx_trash_branch"]);
    expect(db.prepare("SELECT on_delete FROM pragma_foreign_key_list('xattrs')").all()).toEqual([{ on_delete: "CASCADE" }]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    // A new branch never reuses the id of the branch deleted before the upgrade.
    const fresh = vfs.fork("main", "after-upgrade");
    expect(fresh.id).toBeGreaterThan(ghost);

    // Migration 3 gave the idempotency ledger its request hash and commit seq.
    expect(db.prepare("SELECT request_hash, seq FROM idempotency_keys").all()).toEqual([]);

    // Writes keep working on the upgraded schema.
    await vfs.writeFile("/notes/small.md", "changed after upgrade", { idempotencyKey: "after-upgrade" });
    expect(new TextDecoder().decode(await vfs.readFile("/notes/small.md"))).toBe("changed after upgrade");

    // Migration 4 records merges, so a second merge starts from the first one.
    expect((await vfs.merge("feature", "main")).ok).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM merges").get()).toEqual({ n: 1 });
  });

  it("stops the upgrade and leaves a version 1 database untouched when a row breaks a rule", async () => {
    const { db, blobs } = await legacyDatabase();
    db.exec("UPDATE inode_revs SET storage = 'bogus' WHERE ino = 1");
    const before = rows(db, "inode_revs").length;

    let caught: unknown;
    try {
      openEngine(db, blobs);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SchemaMigrationError);
    expect((caught as SchemaMigrationError).message).toMatch(/still at version 1.*CHECK constraint failed/s);
    expect((caught as SchemaMigrationError).failedVersion).toBe(2);

    expect(schemaVersionOf(new NodeSqliteAdapter(db))).toBe(1);
    expect(tableNames(db).filter((t) => t.endsWith("__v1"))).toEqual([]);
    expect(indexNames(db)).toContain("idx_inode_revs_lookup");
    expect(rows(db, "inode_revs")).toHaveLength(before);
  });

  it("refuses a database written by a newer build", () => {
    const { db } = createTestEngine();
    db.exec(`UPDATE workspace_meta SET value = '${SCHEMA_VERSION + 1}' WHERE key = 'schema_version'`);
    expect(() => openEngine(db, new MemoryBlobStore())).toThrow(
      new RegExp(`schema version ${SCHEMA_VERSION + 1}, newer than this build`),
    );
  });

  it("runs nothing when the database is already current", async () => {
    const { db, vfs, memoryBlobs } = createTestEngine();
    await vfs.writeFile("/a.txt", "a");
    const again = openEngine(db, memoryBlobs!);
    expect(again.schemaMigration).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION, applied: [], droppedOrphans: {} });
    expect(new TextDecoder().decode(await again.readFile("/a.txt"))).toBe("a");
  });

  it("deleting a branch removes its xattrs and trash entries too (ISS-18)", async () => {
    const { vfs, db } = createTestEngine();
    vfs.fork("main", "tmp");
    await vfs.writeFile("/x.txt", "x", { branch: "tmp" });
    vfs.setXattr("/x.txt", "user.a", "1", { branch: "tmp" });
    await vfs.writeFile("/y.txt", "y", { branch: "tmp" });
    vfs.trash("/y.txt", { branch: "tmp" });
    const id = vfs.listBranches().find((b) => b.name === "tmp")!.id;

    vfs.deleteBranch("tmp");
    for (const t of ["inode_revs", "dentry_revs", "xattrs", "trash_entries", "locks"]) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE branch_id = ?`).get(id)).toEqual({ n: 0 });
    }
  });

  it("still answers the hot lookups from the primary key after dropping the duplicate indexes", () => {
    const { db } = createTestEngine();
    const plan = (q: string) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${q}`).all() as { detail: string }[]).map((r) => r.detail).join(" | ");
    const inode = plan(
      "SELECT * FROM inode_revs WHERE branch_id = 1 AND ino = 1 AND seq <= 9 ORDER BY seq DESC LIMIT 1",
    );
    const dentry = plan(
      "SELECT * FROM dentry_revs WHERE branch_id = 1 AND parent_ino = 1 AND name = 'a' AND seq <= 9 ORDER BY seq DESC LIMIT 1",
    );
    const xattr = plan(
      "SELECT * FROM xattrs WHERE branch_id = 1 AND ino = 1 AND name = 'a' AND seq <= 9 ORDER BY seq DESC LIMIT 1",
    );
    for (const p of [inode, dentry, xattr]) {
      expect(p).toMatch(/SEARCH .* USING INDEX sqlite_autoindex_\w+_1/);
      expect(p).not.toMatch(/TEMP B-TREE/);
    }
  });
});

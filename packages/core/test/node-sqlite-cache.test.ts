import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { NodeSqliteAdapter } from "../src/storage.ts";

describe("Node SQLite statement cache", () => {
  it("reuses SQL across operations while rebinding every parameter", () => {
    const db = new DatabaseSync(":memory:");
    const prepare = vi.spyOn(db, "prepare");
    const sql = new NodeSqliteAdapter(db);
    try {
      sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT)");
      const insert = "INSERT INTO items (value) VALUES (?)";
      expect(sql.run(insert, "first")).toEqual({ changes: 1, lastInsertRowid: 1 });
      expect(sql.run(insert, "second")).toEqual({ changes: 1, lastInsertRowid: 2 });
      const select = "SELECT value FROM items WHERE id = ?";
      expect(sql.all(select, 1)).toEqual([{ value: "first" }]);
      expect(sql.first(select, 2)).toEqual({ value: "second" });
      expect(sql.first(select, 3)).toBeNull();
      expect(prepare.mock.calls.map(([query]) => query)).toEqual([insert, select]);
      expect(() => sql.transaction(() => {
        sql.run(insert, "rolled back");
        throw new Error("rollback");
      })).toThrow("rollback");
      expect(sql.first(select, 3)).toBeNull();
      sql.transaction(() => sql.run(insert, "committed"));
      expect(sql.first(select, 3)).toEqual({ value: "committed" });
    } finally {
      db.close();
    }
  });

  it("evicts least recently used statements at the configured capacity", () => {
    const db = new DatabaseSync(":memory:");
    const prepare = vi.spyOn(db, "prepare");
    const sql = new NodeSqliteAdapter(db, { maxCachedStatements: 2 });
    try {
      sql.first("SELECT 1");
      sql.first("SELECT 2");
      sql.first("SELECT 1");
      sql.first("SELECT 3");
      sql.first("SELECT 1");
      sql.first("SELECT 2");
      expect(prepare.mock.calls.map(([query]) => query)).toEqual(["SELECT 1", "SELECT 2", "SELECT 3", "SELECT 2"]);
    } finally {
      db.close();
    }
  });

  it("supports disabling caching", () => {
    const db = new DatabaseSync(":memory:");
    const prepare = vi.spyOn(db, "prepare");
    const sql = new NodeSqliteAdapter(db, { maxCachedStatements: 0 });
    try {
      expect(sql.first("SELECT ? AS value", 1)).toEqual({ value: 1 });
      expect(sql.first("SELECT ? AS value", 2)).toEqual({ value: 2 });
      expect(prepare).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  });

  it("invalidates cached statements on exec and closes the database on close", () => {
    const db = new DatabaseSync(":memory:");
    const prepare = vi.spyOn(db, "prepare");
    const close = vi.spyOn(db, "close");
    const sql = new NodeSqliteAdapter(db);
    sql.exec("CREATE TABLE sample (value INTEGER); INSERT INTO sample VALUES (1)");
    expect(sql.first("SELECT value FROM sample")).toEqual({ value: 1 });
    sql.exec("DROP TABLE sample; CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('new')");
    expect(sql.first("SELECT value FROM sample")).toEqual({ value: "new" });
    expect(prepare).toHaveBeenCalledTimes(2);
    sql.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(() => sql.first("SELECT 1")).toThrow(/closed/i);
    expect(prepare).toHaveBeenCalledTimes(2);
    sql.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid capacity %s", (capacity) => {
    const db = new DatabaseSync(":memory:");
    try {
      expect(() => new NodeSqliteAdapter(db, { maxCachedStatements: capacity })).toThrow(RangeError);
    } finally {
      db.close();
    }
  });
});

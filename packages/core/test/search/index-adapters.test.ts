import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  D1SearchIndexAdapter,
  LocalSqliteFtsAdapter,
  MCPFS_D1_INDEX_SQL,
  NodeSqliteAdapter,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type IndexedDocument,
  type SearchIndexAdapter,
} from "../../src/index.ts";

// DUP-08: the D1 adapter and the local SQLite adapter each carried their own copy of every
// statement, and the schema lives both in MCPFS_D1_INDEX_SQL and in the Worker's migration
// files. Now one implementation runs both; these tests hold the copies that must stay as files
// to the same schema, and both adapters to the same behaviour.

const MIGRATIONS_DIR = join(import.meta.dirname, "../../../worker/migrations");

function schemaOf(db: DatabaseSync): { type: string; name: string; sql: string }[] {
  const rows = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").all() as {
    type: string;
    name: string;
    sql: string;
  }[];
  return rows.map((r) => ({ type: r.type, name: r.name, sql: r.sql.replace(/\s+/g, " ").trim() }));
}

/** A D1 binding over node:sqlite. `batch` runs in one transaction, as D1's does. */
function fakeD1(db: DatabaseSync, opts: { batch: boolean; failOn?: RegExp } = { batch: true }) {
  const exec = (sql: string, args: unknown[]) => {
    if (opts.failOn?.test(sql)) throw new Error("D1_ERROR: injected failure");
    return db.prepare(sql);
  };
  const statement = (sql: string, args: unknown[]): D1PreparedStatementLike & { runSync(): void } => ({
    runSync() {
      exec(sql, args).run(...(args as never[]));
    },
    async run() {
      exec(sql, args).run(...(args as never[]));
      return {};
    },
    async all<T>() {
      return { results: exec(sql, args).all(...(args as never[])) as T[] };
    },
    async first<T>() {
      return (exec(sql, args).get(...(args as never[])) ?? null) as T | null;
    },
  });
  const d1: D1DatabaseLike = {
    prepare: (sql) => ({ bind: (...args) => statement(sql, args) }),
  };
  if (opts.batch) {
    d1.batch = async (statements) => {
      db.exec("BEGIN");
      try {
        for (const st of statements) (st as ReturnType<typeof statement>).runSync();
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      return [];
    };
  }
  return d1;
}

function d1Db(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(MCPFS_D1_INDEX_SQL);
  return db;
}

const adapters: [string, () => SearchIndexAdapter][] = [
  ["local SQLite", () => new LocalSqliteFtsAdapter(new NodeSqliteAdapter(new DatabaseSync(":memory:")))],
  ["D1", () => new D1SearchIndexAdapter(fakeD1(d1Db()))],
  ["D1 without batch()", () => new D1SearchIndexAdapter(fakeD1(d1Db(), { batch: false }))],
];

function doc(path: string, content: string, branch = "main"): IndexedDocument {
  return { workspace: "w", branch, path, title: path.split("/").pop()!, content, contentHash: path, size: content.length, mtimeMs: 1 };
}

describe("D1 migrations match MCPFS_D1_INDEX_SQL", () => {
  it("applying every migration file in order gives the same schema", () => {
    const fromCode = new DatabaseSync(":memory:");
    fromCode.exec(MCPFS_D1_INDEX_SQL);
    const fromFiles = new DatabaseSync(":memory:");
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) fromFiles.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
    expect(schemaOf(fromFiles)).toEqual(schemaOf(fromCode));
  });

  it("MCPFS_D1_INDEX_SQL can run again on a database that already has it", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(MCPFS_D1_INDEX_SQL);
    expect(() => db.exec(MCPFS_D1_INDEX_SQL)).not.toThrow();
  });
});

describe.each(adapters)("%s search index", (_name, make) => {
  it("scopes a search to a directory, not a string prefix", async () => {
    const idx = make();
    for (const d of [
      doc("/notes/a.md", "budget plan"),
      doc("/notes", "budget root file"),
      doc("/notes-old/b.md", "budget old"),
      doc("/notesX.md", "budget sibling"),
    ]) {
      await idx.upsert(d);
    }
    const hits = await idx.search({ workspace: "w", branch: "main", query: "budget", pathPrefix: "/notes" });
    expect(hits.map((h) => h.path).sort()).toEqual(["/notes", "/notes/a.md"]);
  });

  it("treats _ and % in the scope as plain characters", async () => {
    const idx = make();
    await idx.upsert(doc("/my_notes/a.md", "budget"));
    await idx.upsert(doc("/myXnotes/b.md", "budget"));
    await idx.upsert(doc("/100%/c.md", "budget"));
    await idx.upsert(doc("/1000/d.md", "budget"));
    const underscore = await idx.search({ workspace: "w", branch: "main", query: "budget", pathPrefix: "/my_notes" });
    expect(underscore.map((h) => h.path)).toEqual(["/my_notes/a.md"]);
    const percent = await idx.search({ workspace: "w", branch: "main", query: "budget", pathPrefix: "/100%" });
    expect(percent.map((h) => h.path)).toEqual(["/100%/c.md"]);
  });

  it("searches everything with no scope or with /", async () => {
    const idx = make();
    await idx.upsert(doc("/a.md", "budget"));
    await idx.upsert(doc("/x/b.md", "budget"));
    expect(await idx.search({ workspace: "w", branch: "main", query: "budget" })).toHaveLength(2);
    expect(await idx.search({ workspace: "w", branch: "main", query: "budget", pathPrefix: "/" })).toHaveLength(2);
  });

  it("upserts, removes, removes a tree and copies a branch", async () => {
    const idx = make();
    await idx.upsert(doc("/d/a.md", "alpha"));
    await idx.upsert(doc("/d/a.md", "beta"));
    await idx.upsert(doc("/d/sub/b.md", "beta"));
    await idx.upsert(doc("/e.md", "beta"));
    const q = (branch = "main") => idx.search({ workspace: "w", branch, query: "beta" }).then((h) => h.map((x) => x.path).sort());
    expect(await idx.search({ workspace: "w", branch: "main", query: "alpha" })).toEqual([]);
    await idx.copyBranch!("w", "main", "dev");
    await idx.remove("w", "main", "/e.md");
    await idx.removeTree!("w", "main", "/d");
    expect(await q()).toEqual([]);
    expect(await q("dev")).toEqual(["/d/a.md", "/d/sub/b.md", "/e.md"]);
    await idx.removeBranch!("w", "dev");
    expect(await q("dev")).toEqual([]);
  });
});

describe("D1 copyBranch", () => {
  it("runs as one batch, so a failed copy leaves the target branch as it was", async () => {
    const db = d1Db();
    const ok = new D1SearchIndexAdapter(fakeD1(db));
    await ok.upsert(doc("/keep.md", "budget", "dev"));
    await ok.upsert(doc("/src.md", "budget", "main"));
    const failing = new D1SearchIndexAdapter(fakeD1(db, { batch: true, failOn: /^INSERT INTO mcpfs_files[\s\S]*SELECT/ }));
    await expect(failing.copyBranch("w", "main", "dev")).rejects.toThrow(/injected/);
    const dev = await ok.search({ workspace: "w", branch: "dev", query: "budget" });
    expect(dev.map((h) => h.path)).toEqual(["/keep.md"]);
  });
});

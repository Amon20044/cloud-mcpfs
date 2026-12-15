import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  LinuxVfsEngine,
  LocalSqliteFtsAdapter,
  MemoryBlobStore,
  NodeSqliteAdapter,
  type IndexedDocument,
  type SearchIndexAdapter,
} from "../../src/index.ts";

/**
 * The search index must follow every change to the tree, not only writeFile.
 * These tests ask the index itself, because the layered search hides deleted paths
 * and falls back to a content scan, which would cover up a stale index.
 */

const WS = "index-sync";

function makeEngine(index?: SearchIndexAdapter) {
  const fts = new LocalSqliteFtsAdapter(new NodeSqliteAdapter(new DatabaseSync(":memory:")));
  const vfs = new LinuxVfsEngine({
    workspaceId: WS,
    sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")),
    blobs: new MemoryBlobStore(),
    searchIndex: index ?? fts,
  });
  return { vfs, fts };
}

async function indexed(index: SearchIndexAdapter, query: string, branch = "main"): Promise<string[]> {
  const hits = await index.search({ workspace: WS, branch, query, limit: 100 });
  return hits.map((h) => h.path).sort();
}

/** The built-in adapter with the optional bulk methods hidden, as a minimal custom adapter would be. */
function minimalAdapter(inner: SearchIndexAdapter): SearchIndexAdapter {
  return {
    name: "minimal",
    upsert: (doc) => inner.upsert(doc),
    remove: (ws, branch, path) => inner.remove(ws, branch, path),
    search: (opts) => inner.search(opts),
  };
}

describe("search index follows the tree", () => {
  it("rename moves a file's document to the new path", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/draft.md", "zebra notes");
    vfs.rename("/draft.md", "/final.md");
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "zebra")).toEqual(["/final.md"]);
  });

  it("rename of a directory moves every document under it", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/old/a.md", "walrus one", { createParents: true });
    await vfs.writeFile("/old/deep/b.md", "walrus two", { createParents: true });
    vfs.rename("/old", "/new");
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "walrus")).toEqual(["/new/a.md", "/new/deep/b.md"]);
  });

  it("copyFile indexes the copy", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/src.md", "pelican facts");
    vfs.copyFile("/src.md", "/dst.md");
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "pelican")).toEqual(["/dst.md", "/src.md"]);
  });

  it("a hard link is indexed, and a write through one link updates the other", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/a.md", "otter");
    vfs.link("/a.md", "/b.md");
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "otter")).toEqual(["/a.md", "/b.md"]);

    await vfs.writeFile("/a.md", "beaver");
    expect(await vfs.readText("/b.md")).toBe("beaver");
    expect(await indexed(fts, "otter")).toEqual([]);
    expect(await indexed(fts, "beaver")).toEqual(["/a.md", "/b.md"]);
  });

  it("trash removes a directory's documents and restoreTrash brings them back", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/proj/a.md", "heron", { createParents: true });
    await vfs.writeFile("/proj/sub/b.md", "heron", { createParents: true });
    const entry = vfs.trash("/proj");
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "heron")).toEqual([]);

    vfs.restoreTrash(entry.id, { restorePath: "/back" });
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "heron")).toEqual(["/back/a.md", "/back/sub/b.md"]);
  });

  it("rm -r removes every document under the directory", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/tmp/x/y.md", "lemur", { createParents: true });
    await vfs.writeFile("/keep.md", "lemur");
    vfs.rm("/tmp", { recursive: true });
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "lemur")).toEqual(["/keep.md"]);
  });

  it("removing a directory leaves siblings that share its prefix or contain LIKE wildcards", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/a_b/f.md", "ibis", { createParents: true });
    await vfs.writeFile("/aXb/f.md", "ibis", { createParents: true });
    await vfs.writeFile("/a_b2/f.md", "ibis", { createParents: true });
    vfs.trash("/a_b");
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "ibis")).toEqual(["/aXb/f.md", "/a_b2/f.md"]);
  });

  it("a fork has its source's documents as they were at the fork", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/doc.md", "alpha");
    vfs.fork("main", "feature");
    await vfs.writeFile("/doc.md", "bravo"); // main moves on after the fork
    await vfs.writeFile("/doc.md", "charlie", { branch: "feature" });
    await vfs.flushSearchIndex();

    expect(await indexed(fts, "alpha", "feature")).toEqual([]);
    expect(await indexed(fts, "charlie", "feature")).toEqual(["/doc.md"]);
    expect(await indexed(fts, "bravo", "main")).toEqual(["/doc.md"]);
    expect(await indexed(fts, "bravo", "feature")).toEqual([]);
  });

  it("a fork made before the source's later write is indexed with the fork-time content", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/doc.md", "alpha");
    await vfs.writeFile("/other.md", "delta");
    vfs.fork("main", "feature");
    // Both changes are queued behind the fork's index update.
    vfs.rename("/doc.md", "/moved.md");
    await vfs.writeFile("/other.md", "echo");
    await vfs.flushSearchIndex();

    expect(await indexed(fts, "alpha", "feature")).toEqual(["/doc.md"]);
    expect(await indexed(fts, "delta", "feature")).toEqual(["/other.md"]);
    expect(await indexed(fts, "echo", "feature")).toEqual([]);
    expect(await indexed(fts, "alpha", "main")).toEqual(["/moved.md"]);
  });

  it("a fork is indexed by an adapter without copyBranch", async () => {
    const { vfs, fts } = makeEngine();
    const minimal = minimalAdapter(fts);
    const engine = new LinuxVfsEngine({
      workspaceId: WS,
      sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")),
      blobs: new MemoryBlobStore(),
      searchIndex: minimal,
    });
    void vfs;
    await engine.writeFile("/n/doc.md", "gecko", { createParents: true });
    engine.fork("main", "f1");
    await engine.flushSearchIndex();
    expect(await indexed(fts, "gecko", "f1")).toEqual(["/n/doc.md"]);

    engine.deleteBranch("f1");
    await engine.flushSearchIndex();
    expect(await indexed(fts, "gecko", "f1")).toEqual([]);
  });

  it("deleteBranch removes the branch's documents", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/doc.md", "moose");
    vfs.fork("main", "tmp");
    await vfs.writeFile("/only-tmp.md", "moose", { branch: "tmp" });
    vfs.deleteBranch("tmp");
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "moose", "tmp")).toEqual([]);
    expect(await indexed(fts, "moose", "main")).toEqual(["/doc.md"]);

    // A new branch with the same name starts clean.
    vfs.fork("main", "tmp");
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "moose", "tmp")).toEqual(["/doc.md"]);
  });

  it("restore rewinds the index with the files", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/keep.md", "falcon");
    await vfs.writeFile("/gone.md", "falcon");
    vfs.snapshot("before");
    await vfs.writeFile("/keep.md", "osprey");
    await vfs.writeFile("/new.md", "osprey");
    vfs.unlink("/gone.md");
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "osprey")).toEqual(["/keep.md", "/new.md"]);

    vfs.restore("before");
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "falcon")).toEqual(["/gone.md", "/keep.md"]);
    expect(await indexed(fts, "osprey")).toEqual([]);
  });

  it("merge brings the source's changes into the target's index", async () => {
    const { vfs, fts } = makeEngine();
    await vfs.writeFile("/doc.md", "kestrel");
    vfs.fork("main", "feature");
    await vfs.writeFile("/doc.md", "condor", { branch: "feature" });
    await vfs.writeFile("/added.md", "condor", { branch: "feature" });
    const result = await vfs.merge("feature", "main");
    expect(result.ok).toBe(true);
    await vfs.flushSearchIndex();
    expect(await indexed(fts, "condor", "main")).toEqual(["/added.md", "/doc.md"]);
    expect(await indexed(fts, "kestrel", "main")).toEqual([]);
  });

  it("the layered search finds a renamed file through the index", async () => {
    const { vfs } = makeEngine();
    await vfs.writeFile("/draft.md", "narwhal migration");
    vfs.rename("/draft.md", "/final.md");
    await vfs.flushSearchIndex();
    const res = await vfs.search("narwhal", { layers: ["L2:d1-fts5"] });
    expect(res.hits.map((h) => h.path)).toEqual(["/final.md"]);
  });

  it("overlapping writes and a rename leave the index on the final state", async () => {
    const { vfs, fts } = makeEngine();
    await Promise.all([
      vfs.writeFile("/race.md", "first puffin"),
      vfs.writeFile("/race.md", "second tern"),
      vfs.writeFile("/race.md", "third gannet"),
    ]);
    vfs.rename("/race.md", "/done.md");
    await vfs.flushSearchIndex();
    const final = await vfs.readText("/done.md");
    const word = final.split(" ")[1]!;
    expect(await indexed(fts, word)).toEqual(["/done.md"]);
    for (const other of ["puffin", "tern", "gannet"].filter((w) => w !== word)) {
      expect(await indexed(fts, other)).toEqual([]);
    }
  });

  it("a failing index never fails or blocks the change", async () => {
    const broken: SearchIndexAdapter = {
      name: "broken",
      upsert: async (_doc: IndexedDocument) => {
        throw new Error("index down");
      },
      remove: async () => {
        throw new Error("index down");
      },
      search: async () => [],
    };
    const { vfs } = makeEngine(broken);
    await vfs.writeFile("/a.md", "fine");
    vfs.rename("/a.md", "/b.md");
    vfs.fork("main", "f");
    vfs.deleteBranch("f");
    await vfs.flushSearchIndex();
    expect(await vfs.readText("/b.md")).toBe("fine");
  });
});

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentMemory, LinuxVfsEngine, LocalSqliteFtsAdapter, MemoryBlobStore, NodeSqliteAdapter } from "../../src/index.ts";

// ISS-34: a number in a query matched inside longer numbers. "93" found "44.931Z" in a
// note's updated_at time, because the index matched every token that starts with 93 and the
// path layer matched any substring. A search for a number now finds that number only.

const WS = "numbers";

async function engine(indexed: boolean) {
  const vfs = new LinuxVfsEngine({
    workspaceId: WS,
    sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")),
    blobs: new MemoryBlobStore(),
    searchIndex: indexed ? new LocalSqliteFtsAdapter(new NodeSqliteAdapter(new DatabaseSync(":memory:"))) : undefined,
  });
  await vfs.writeFile("/notes/bandwidth.md", "Uploads use 93% of the bandwidth.\n", { createParents: true });
  await vfs.writeFile("/notes/meta.md", "updated_at: 2026-01-02T03:04:44.931Z\nretries: 1930\n", { createParents: true });
  await vfs.writeFile("/logs/run-931.log", "nothing here\n", { createParents: true });
  await vfs.writeFile("/notes/release.md", "Shipped in release 2026 after the 12 checks.\n", { createParents: true });
  await vfs.flushSearchIndex?.();
  return vfs;
}

async function paths(vfs: LinuxVfsEngine, query: string, mode: "balanced" | "deep") {
  const res = await vfs.search(query, { mode, limit: 20 });
  return res.hits.map((h) => h.path).sort();
}

describe.each([
  ["with the search index", true, "balanced"],
  ["with the deep scan", false, "deep"],
] as const)("number terms match whole numbers only (ISS-34), %s", (_label, indexed, mode) => {
  it("93 finds 93% and not 931 or 1930", async () => {
    const vfs = await engine(indexed);
    expect(await paths(vfs, "93", mode)).toEqual(["/notes/bandwidth.md"]);
  });

  it("2026 finds the year, also inside a date", async () => {
    const vfs = await engine(indexed);
    expect(await paths(vfs, "2026", mode)).toEqual(["/notes/meta.md", "/notes/release.md"]);
  });

  it("931 finds the log named for it, and the timestamp part 931Z by its full token", async () => {
    const vfs = await engine(indexed);
    expect(await paths(vfs, "931", mode)).toEqual(["/logs/run-931.log"]);
    expect(await paths(vfs, "931z", mode)).toEqual(["/notes/meta.md"]);
  });

  it("words still match by prefix", async () => {
    const vfs = await engine(indexed);
    expect(await paths(vfs, "bandw", mode)).toEqual(["/notes/bandwidth.md"]);
  });
});

describe("excerpts point at the matching number", () => {
  it("the snippet for 93 shows 93%, not the timestamp", async () => {
    const vfs = new LinuxVfsEngine({
      workspaceId: WS,
      sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")),
      blobs: new MemoryBlobStore(),
    });
    await vfs.writeFile("/n.md", `updated_at: 2026-01-02T03:04:44.931Z\n${"filler ".repeat(40)}\nUploads use 93% of it.\n`);
    const [hit] = (await vfs.search("93", { mode: "deep" })).hits;
    expect(hit?.line).toBe(3);
    expect(hit?.snippet).toContain("93%");
  });
});

describe("memory recall and timestamps", () => {
  afterEach(() => vi.useRealTimers());

  it("a note written at ...44.931Z is not recalled for 93", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-02T03:04:44.931Z"));
    const vfs = await engine(true);
    const mem = new AgentMemory(vfs);
    await mem.remember({ tier: "semantic", key: "db", content: "We use SQLite." });
    await mem.remember({ tier: "semantic", key: "net", content: "Uploads use 93% of the bandwidth." });
    const recalled = await mem.recall("93");
    expect(recalled.hits.map((h) => h.path)).toEqual([expect.stringContaining("net")]);
  });
});

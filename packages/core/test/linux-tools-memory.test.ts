import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentMemory,
  LinuxVfsEngine,
  LocalSqliteFtsAdapter,
  MemoryBlobStore,
  NodeSqliteAdapter,
} from "../src/index.ts";

function makeFullVfs() {
  const db = new DatabaseSync(":memory:");
  const sql = new NodeSqliteAdapter(db);
  const ftsDb = new DatabaseSync(":memory:");
  const searchIndex = new LocalSqliteFtsAdapter(new NodeSqliteAdapter(ftsDb));
  const blobs = new MemoryBlobStore();
  const vfs = new LinuxVfsEngine({
    workspaceId: "power-ws",
    sql,
    blobs,
    searchIndex,
    config: {
      defaultBranch: "trunk",
      blobKeyPrefix: "custom-prefix",
      inlineThresholdBytes: 8 * 1024,
      memory: { rootDir: "/brain", sessionBranchPrefix: "run/" },
    },
  });
  return { vfs, blobs };
}

describe("Complete Linux power tools, zero-hardcoding config, 4-layer parallel search & AgentMemory", () => {
  it("supports cat/head/tail/wc/touch, surgical line edits, copyLines X..Y, occurrences, replaceInFiles, diffFiles, du, and batch I/O", async () => {
    const { vfs } = makeFullVfs();
    expect(vfs.listBranches()[0]!.name).toBe("trunk");

    await vfs.touch("/empty.log");
    expect(vfs.stat("/empty.log").size).toBe(0);

    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}: alpha beta ${i % 3 === 0 ? "TOKEN" : "plain"}`);
    await vfs.writeFile("/src/sample.txt", lines.join("\n"), { createParents: true });

    // cat with line range & line numbers
    const slice = await vfs.cat("/src/sample.txt", { startLine: 3, endLine: 6, numberLines: true });
    expect(slice.totalLines).toBe(12);
    expect(slice.hasMore).toBe(true);
    expect(slice.content).toContain("3 | line 3:");
    expect(slice.content.split("\n").length).toBe(4);

    // head, tail, wc
    expect((await vfs.head("/src/sample.txt", 2)).content.split("\n").length).toBe(2);
    expect((await vfs.tail("/src/sample.txt", 3)).startLine).toBe(10);
    const wc = await vfs.wc("/src/sample.txt");
    expect(wc.lines).toBe(12);
    expect(wc.words).toBeGreaterThan(30);

    // editLines, insertLines, deleteLines
    await vfs.editLines("/src/sample.txt", { startLine: 2, endLine: 3, replacement: "REPLACED_2\nREPLACED_3" });
    expect((await vfs.cat("/src/sample.txt", { startLine: 2, endLine: 3 })).content).toBe("REPLACED_2\nREPLACED_3");

    await vfs.insertLines("/src/sample.txt", { afterLine: 0, content: "# HEADER" });
    expect((await vfs.head("/src/sample.txt", 1)).content).toBe("# HEADER");

    await vfs.deleteLines("/src/sample.txt", { startLine: 1, endLine: 1 });
    expect((await vfs.head("/src/sample.txt", 1)).content).toContain("line 1:");

    // copyLines X..Y to another file (overwrite, append, insert)
    const copied = await vfs.copyLines("/src/sample.txt", "/out/excerpt.txt", {
      startLine: 2,
      endLine: 4,
      insertMode: "overwrite",
    });
    expect(copied.copiedLines).toBe(3);
    expect(await vfs.readText("/out/excerpt.txt")).toContain("REPLACED_2");

    await vfs.copyLines("/src/sample.txt", "/out/excerpt.txt", {
      startLine: 10,
      endLine: 11,
      insertMode: "append",
    });
    expect((await vfs.wc("/out/excerpt.txt")).lines).toBe(5);

    // searchOccurrences with multiple hits & context lines
    await vfs.writeFile("/src/dup.txt", "TOKEN one TOKEN two\nplain line\nTOKEN three\n");
    const occ = await vfs.searchOccurrences("TOKEN", { path: "/src", contextLines: 1 });
    expect(occ.totalMatches).toBeGreaterThanOrEqual(6);
    expect(occ.filesMatched).toBe(2);
    expect(occ.matches.some((m) => m.path === "/src/dup.txt" && m.line === 1 && m.column > 5)).toBe(true);

    // replaceInFiles (dryRun then apply)
    const dry = await vfs.replaceInFiles("TOKEN", "SIGNAL", { rootPath: "/src", dryRun: true });
    expect(dry.totalReplacements).toBeGreaterThanOrEqual(6);
    expect(await vfs.readText("/src/dup.txt")).toContain("TOKEN");

    const applied = await vfs.replaceInFiles("TOKEN", "SIGNAL", { rootPath: "/src" });
    expect(applied.filesChanged).toBe(2);
    expect(await vfs.readText("/src/dup.txt")).not.toContain("TOKEN");

    // diffFiles
    const diff = await vfs.diffFiles("/src/sample.txt", "/out/excerpt.txt");
    expect(diff.unified).toContain("--- trunk:/src/sample.txt");

    // batchWrite & batchRead & du
    const bw = await vfs.batchWrite([
      { path: "/batch/a.ts", content: "export const a = 1;" },
      { path: "/batch/b.ts", content: "export const b = 2;" },
      { path: "/batch/c.ts", content: "export const c = 3;" },
    ]);
    expect(bw.every((r) => r.ok)).toBe(true);
    const br = await vfs.batchRead(["/batch/a.ts", "/batch/b.ts", "/batch/missing.ts"]);
    expect(br[0]!.ok && br[1]!.ok && !br[2]!.ok).toBe(true);
    expect(vfs.du("/").length).toBeGreaterThan(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs 4-layer parallel search (L0:cwd + L1:tree + L2:FTS5 + L3:deep) and AgentMemory lifecycle", async () => {
    // Notes carry an updated_at time, and search matches a term like "93" anywhere in a file,
    // so a run whose clock read ...:44.931Z found "93% upload bandwidth" on trunk. Pin the
    // clock to a time that holds none of the query's terms.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
    const { vfs } = makeFullVfs();
    const mem = new AgentMemory(vfs);
    expect(mem.layout.rootDir).toBe("/brain");

    // Remember facts across semantic, procedural, and episodic tiers
    const r1 = await mem.remember({
      tier: "semantic",
      key: "cloudflare-architecture",
      content: "Cloud MCPFS separates SQLite metadata in Durable Objects from FastCDC immutable blobs in R2.",
      tags: ["cloudflare", "r2", "sqlite"],
      confidence: 0.98,
    });
    expect(r1.path).toBe("/brain/semantic/cloudflare-architecture.md");

    await mem.remember({
      tier: "procedural",
      key: "incident-rollback",
      content: "Always create an O(1) snapshot before running multi-file agent refactors so rollback is instant.",
      tags: ["runbook", "rollback"],
    });

    // 4-layer parallel recall hits L2 FTS5 index!
    const recalled = await mem.recall("FastCDC Durable Objects");
    expect(recalled.layersRun).toContain("L2:d1-fts5");
    expect(recalled.hits.length).toBeGreaterThan(0);
    expect(recalled.hits[0]!.path).toBe("/brain/semantic/cloudflare-architecture.md");

    // Session isolation via O(1) CoW fork + consolidate back to default branch
    const sess = mem.startSession("task-42");
    expect(sess.branch).toBe("run/task-42");
    await mem.remember({
      tier: "episodic",
      key: "bench-observation",
      content: "FastCDC saved 93% upload bandwidth on a 2 MiB mid-file insert.",
      branch: sess.branch,
    });

    // Not visible on trunk before consolidation
    const before = await mem.recall("93% upload bandwidth");
    expect(before.hits.length).toBe(0);

    // Consolidate cleanly with auto-checkpoint + 3-way merge
    const consolidated = await mem.consolidateSession(sess.branch);
    expect(consolidated.merge.ok).toBe(true);
    expect(consolidated.merge.applied).toBeGreaterThanOrEqual(1);

    // Corrupt memory and roll back cleanly via checkpoint
    await mem.remember({ tier: "semantic", key: "hallucination", content: "wrong fact" });
    mem.rollback(consolidated.checkpoint.name);
    expect(() => vfs.stat("/brain/semantic/hallucination.md")).toThrowError(/ENOENT/);
  });
});

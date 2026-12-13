import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  AgentMemory,
  dispatchMcpTool,
  LinuxVfsEngine,
  LocalSqliteFtsAdapter,
  MCP_TOOLS,
  MemoryBlobStore,
  NodeSqliteAdapter,
  PosixError,
  SessionNavigator,
} from "../src/index.ts";

function makeVfs(withFts = true) {
  const sql = new NodeSqliteAdapter(new DatabaseSync(":memory:"));
  const fts = withFts ? new LocalSqliteFtsAdapter(new NodeSqliteAdapter(new DatabaseSync(":memory:"))) : null;
  const blobs = new MemoryBlobStore();
  const vfs = new LinuxVfsEngine({
    workspaceId: "spec-evolution",
    sql,
    blobs,
    searchIndex: fts,
  });
  return { vfs, blobs };
}

describe("Cloud-MCPFS spec evolution (idempotency, patches, versions, trash, xattrs, session cwd, resource-bounded search)", () => {
  it("deduplicates retried writes & surgical edits via idempotencyKey", async () => {
    const { vfs } = makeVfs();
    const s1 = await vfs.writeFile("/app.ts", "const x = 1;\n", {
      createParents: true,
      idempotencyKey: "task-01-write",
    });
    // Retry with same idempotencyKey returns cached stat without incrementing version
    const s2 = await vfs.writeFile("/app.ts", "const x = 1;\n", {
      idempotencyKey: "task-01-write",
    });
    expect(s2.version).toBe(s1.version);

    const e1 = await vfs.editFile("/app.ts", "const x = 1;", "const x = 2;", {
      expectedVersion: s1.version,
      idempotencyKey: "task-01-edit",
    });
    // Network retry after edit already succeeded must return cached result cleanly (not throw target-not-found!)
    const e2 = await vfs.editFile("/app.ts", "const x = 1;", "const x = 2;", {
      expectedVersion: s1.version,
      idempotencyKey: "task-01-edit",
    });
    expect(e2.stat.version).toBe(e1.stat.version);
    expect(await vfs.readText("/app.ts")).toBe("const x = 2;\n");

    // Reusing an idempotencyKey on a different path rejects with EEXIST
    await expect(
      vfs.writeFile("/other.ts", "nope", { idempotencyKey: "task-01-write" }),
    ).rejects.toThrow(PosixError);
  });

  it("supports prepend, same-file and cross-file moveLines, and verified unified diff preview/applyPatch", async () => {
    const { vfs } = makeVfs();
    await vfs.writeFile("/code.ts", ["line1", "line2", "line3", "line4", "line5"].join("\n"), { createParents: true });

    await vfs.prepend("/code.ts", "// header\n");
    expect((await vfs.readText("/code.ts")).startsWith("// header\nline1")).toBe(true);

    // Move lines 2..3 (line1, line2) to /extracted.ts
    const mv = await vfs.moveLines("/code.ts", "/extracted.ts", {
      startLine: 2,
      endLine: 3,
      insertMode: "overwrite",
    });
    expect(mv.movedLines).toBe(2);
    expect(await vfs.readText("/extracted.ts")).toBe("line1\nline2");
    expect(await vfs.readText("/code.ts")).toBe("// header\nline3\nline4\nline5");

    // Unified diff preview + apply
    const patch = [
      "--- a/code.ts",
      "+++ b/code.ts",
      "@@ -1,4 +1,4 @@",
      " // header",
      "-line3",
      "+line3_patched",
      " line4",
      " line5",
    ].join("\n");

    const preview = await vfs.previewPatch("/code.ts", patch);
    expect(preview.ok).toBe(true);
    expect(preview.added).toBe(1);
    expect(preview.removed).toBe(1);
    // File not modified by preview
    expect(await vfs.readText("/code.ts")).toContain("line3\n");

    const applied = await vfs.applyPatch("/code.ts", patch, { idempotencyKey: "patch-1" });
    expect(applied.hunksApplied).toBe(1);
    expect(await vfs.readText("/code.ts")).toContain("line3_patched");

    // Bad context patch must fail cleanly with EAGAIN instead of corrupting file
    await expect(vfs.applyPatch("/code.ts", patch)).rejects.toThrow(PosixError);
  });

  it("tracks checksums, per-file version history, non-destructive restoreVersion, reversible trash (GC-safe), and branch-scoped xattrs", async () => {
    const { vfs, blobs } = makeVfs();
    const bigV1 = "A".repeat(24 * 1024); // >16KiB -> R2 CAS
    await vfs.writeFile("/doc.txt", bigV1, { createParents: true });
    await vfs.writeFile("/doc.txt", "version-2-inline");
    await vfs.writeFile("/doc.txt", "version-3-latest");

    const sum = await vfs.checksum("/doc.txt");
    expect(sum.digest).toHaveLength(64);
    expect((await vfs.verifyChecksum("/doc.txt", `sha256:${sum.digest}`)).valid).toBe(true);
    expect((await vfs.verifyChecksum("/doc.txt", "0".repeat(64))).valid).toBe(false);

    const versions = vfs.listVersions("/doc.txt");
    expect(versions.map((v) => v.version)).toEqual([3, 2, 1]);

    // Restore v1 (which lived in CAS!) as a new forward revision v4
    const restored = await vfs.restoreVersion("/doc.txt", 1);
    expect(restored.stat.version).toBe(4);
    expect((await vfs.readText("/doc.txt")).length).toBe(24 * 1024);

    // Branch-scoped extended attributes
    vfs.setXattr("/doc.txt", "provenance.source", "https://example.org/paper");
    vfs.setXattr("/doc.txt", "review.status", "verified");
    expect(vfs.getXattr("/doc.txt", "provenance.source")).toBe("https://example.org/paper");
    expect(vfs.listXattr("/doc.txt")).toEqual({
      "provenance.source": "https://example.org/paper",
      "review.status": "verified",
    });

    vfs.fork("main", "exp");
    vfs.setXattr("/doc.txt", "review.status", "draft", { branch: "exp" });
    expect(vfs.getXattr("/doc.txt", "review.status", { branch: "main" })).toBe("verified");
    expect(vfs.getXattr("/doc.txt", "review.status", { branch: "exp" })).toBe("draft");
    vfs.removeXattr("/doc.txt", "review.status", { branch: "exp" });
    expect(vfs.getXattr("/doc.txt", "review.status", { branch: "exp" })).toBeNull();

    // Reversible trash: file disappears from directory, survives GC with 0 grace period, and restores intact!
    const trashed = vfs.trash("/doc.txt");
    expect(() => vfs.stat("/doc.txt")).toThrow(PosixError);
    expect(vfs.listTrash().some((t) => t.id === trashed.id)).toBe(true);

    const gcReport = await vfs.gc({ gracePeriodMs: 0 });
    expect(gcReport.deletedBlobs).toBe(0);
    expect(gcReport.liveBlobs).toBeGreaterThan(0);

    const back = vfs.restoreTrash(trashed.id);
    expect(back.restoredPath).toBe("/doc.txt");
    expect((await vfs.readText("/doc.txt")).length).toBe(24 * 1024);
  });

  it("isolates working directories and pushd/popd stacks per SessionNavigator", async () => {
    const { vfs } = makeVfs();
    vfs.mkdir("/projects/alpha/src", { recursive: true });
    vfs.mkdir("/projects/beta/docs", { recursive: true });

    const agentA = new SessionNavigator(vfs);
    const agentB = new SessionNavigator(vfs);

    agentA.cd("/projects/alpha");
    agentA.pushd("src");
    agentB.cd("/projects/beta/docs");

    expect(agentA.pwd()).toBe("/projects/alpha/src");
    expect(agentB.pwd()).toBe("/projects/beta/docs");
    expect(agentA.dirs()).toEqual(["/projects/alpha/src", "/projects/alpha"]);
    expect(agentA.popd()).toBe("/projects/alpha");
    expect(agentA.resolve("../beta")).toBe("/projects/beta");
  });

  it("enforces structured filters, modes, and resource budgets in 4-layer search", async () => {
    const { vfs } = makeVfs(true);
    await vfs.writeFile("/src/engine.ts", "export const token = 'quantum_lattice';\n", { createParents: true });
    await vfs.writeFile("/src/notes.md", "notes about quantum_lattice architecture\n", { createParents: true });
    await vfs.writeFile("/vendor/bundle.min.js", "var x='quantum_lattice';\n", { createParents: true });

    // Quick mode runs only L0/L1 (zero FTS or deep scan)
    const quick = await vfs.search("engine", { mode: "quick" });
    expect(quick.layersRun).not.toContain("L2:d1-fts5");
    expect(quick.layersRun).not.toContain("L3:r2-deep");
    expect(quick.hits[0]?.path).toBe("/src/engine.ts");

    // Balanced mode with extension & exclude filters
    const filtered = await vfs.search("quantum_lattice", {
      mode: "balanced",
      extensions: [".ts", ".md"],
      exclude: ["/vendor/**"],
    });
    expect(filtered.hits.map((h) => h.path).sort()).toEqual(["/src/engine.ts", "/src/notes.md"]);
    expect(filtered.usage.durationMs).toBeGreaterThanOrEqual(0);

    // Budget-capped deep scan reports incomplete + budgetExceeded
    const capped = await vfs.search("quantum_lattice", {
      mode: "deep",
      maxStorageRequests: 1,
    });
    expect(capped.complete).toBe(false);
    expect(capped.budgetExceeded).toBe("requests");
    expect(capped.usage.storageRequests).toBeLessThanOrEqual(1);
  });

  it("supports AgentMemory list, update, supersede with xattr provenance, and canonical MCP registry dispatch", async () => {
    const { vfs } = makeVfs();
    const mem = new AgentMemory(vfs);
    const oldMem = await mem.remember({
      tier: "semantic",
      key: "db-choice",
      content: "We originally evaluated PostgreSQL.",
      tags: ["db"],
    });

    const sup = await mem.supersede(oldMem.path, {
      tier: "semantic",
      key: "db-choice-v2",
      content: "We chose SQLite Durable Objects + D1 FTS5 + R2 CAS.",
      tags: ["db", "architecture"],
    });
    expect(vfs.getXattr(oldMem.path, "memory.superseded_by")).toBe(sup.newPath);
    expect(vfs.getXattr(sup.newPath, "memory.supersedes")).toBe(oldMem.path);
    expect(mem.list({ tier: "semantic" }).length).toBe(2);

    // Verify canonical MCP registry exposes all 56 tools cleanly
    expect(MCP_TOOLS.length).toBe(56);
    const listed = (await dispatchMcpTool(vfs, "memory_list", { tier: "semantic" })) as unknown[];
    expect(listed.length).toBe(2);
  });
});

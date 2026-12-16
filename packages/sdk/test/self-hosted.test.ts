import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSelfHostedMcpfs } from "../src/self-hosted.ts";

describe("Self-hosted plug-in library (SQLite + FTS5 + LocalFileBlobStore / BYO R2-S3)", () => {
  it("persists inline and >16KiB FastCDC CAS files locally with zero hosted workers or external DBs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcpfs-selfhosted-"));
    try {
      const sqlitePath = join(dir, "workspace.db");
      const blobsDir = join(dir, "blobs");

      const drive = createSelfHostedMcpfs({
        workspaceId: "local-agent",
        sqlitePath,
        blobsDir,
        env: {}, // ensure no external R2 env vars leak in
      });

      expect(drive.blobBackend).toBe("local-disk");

      // Write both inline (<16KiB) and CAS (>16KiB) files + AgentMemory
      await drive.vfs.writeFile("/src/hello.ts", "export const msg = 'self-hosted agent drive';\n", { createParents: true });
      const bigPayload = "X".repeat(24 * 1024);
      await drive.vfs.writeFile("/datasets/big.txt", bigPayload, { createParents: true });
      await drive.memory.remember({
        tier: "semantic",
        key: "deployment",
        content: "Runs 100% self-hosted with BYO R2/S3 and SQLite.",
      });

      // Built-in FTS5 4-layer search works out of the box (no D1 needed!)
      const search = await drive.vfs.search("self-hosted", { mode: "balanced" });
      expect(search.hits.length).toBeGreaterThanOrEqual(2);
      expect(search.layersRun).toContain("L2:d1-fts5");

      // All framework adapters & MCP JSON-RPC work directly on the embedded instance
      const openai = drive.openAI({ readOnly: true });
      expect(openai.tools.length).toBeGreaterThan(15);
      const mcp = await drive.handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      expect((mcp.result as { tools: unknown[] }).tools.length).toBe(67);

      drive.close();

      // Re-open from disk and confirm full persistence across restarts!
      const reopened = createSelfHostedMcpfs({ workspaceId: "local-agent", sqlitePath, blobsDir, env: {} });
      expect(await reopened.vfs.readText("/src/hello.ts")).toContain("self-hosted agent drive");
      expect((await reopened.vfs.readText("/datasets/big.txt")).length).toBe(24 * 1024);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createSelfHostedMcpfs reads config from the environment through configFromEnv", () => {
  it("treats empty variables as unset", () => {
    const drive = createSelfHostedMcpfs({
      sqlitePath: ":memory:",
      env: { MCPFS_BRANCH: "", DEFAULT_BRANCH: "", MCPFS_TENANT: "", MCPFS_WORKSPACE: "" },
    });
    expect(drive.vfs.config.defaultBranch).toBe("main");
    expect(drive.vfs.config.tenantId).toBe("default");
    expect(drive.vfs.workspaceId).toBe("default");
  });

  it("stops on a bad number instead of quietly using the default", () => {
    expect(() => createSelfHostedMcpfs({ sqlitePath: ":memory:", env: { MAX_FORK_DEPTH: "lots" } })).toThrow(/MAX_FORK_DEPTH/);
  });

  it("reads the settings that had no variable before", () => {
    const drive = createSelfHostedMcpfs({ sqlitePath: ":memory:", env: { LOCK_TTL_MS: "1234", GC_GRACE_MS: "5" } });
    expect(drive.vfs.config.defaultLockTtlMs).toBe(1234);
    expect(drive.vfs.config.defaultGcGraceMs).toBe(5);
  });

  it("lets opts.config win field by field, including inside memory", () => {
    const drive = createSelfHostedMcpfs({
      sqlitePath: ":memory:",
      env: { MEMORY_ROOT_DIR: "/notes", MAX_FORK_DEPTH: "9" },
      config: { maxForkDepth: 3, memory: { sessionBranchPrefix: "s/" } },
    });
    expect(drive.vfs.config.maxForkDepth).toBe(3);
    expect(drive.vfs.config.memory.rootDir).toBe("/notes");
    expect(drive.vfs.config.memory.sessionBranchPrefix).toBe("s/");
  });
});

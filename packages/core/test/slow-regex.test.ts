import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { AgentMemory, bearerToken, LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter } from "../src/index.ts";

// CodeQL flagged two regexes that backtrack quadratically on long runs: the Bearer header
// parse (/^Bearer\s+(.+)$/i on many spaces) and the memory key slug (/[-/]+$/ on many
// dashes). A memory key comes from a tool call body, so one request could pin the CPU.

describe("no quadratic regexes on caller input", () => {
  it("parses Bearer headers the same way, fast", () => {
    expect(bearerToken("Bearer abc")).toBe("abc");
    expect(bearerToken("  bearer   abc  ")).toBe("abc");
    expect(bearerToken("BEARER\tabc")).toBe("abc");
    for (const h of [undefined, null, "", "Bearer", "Bearer ", "Bearerabc", "Basic abc", "Bearer a\nb"]) {
      expect(bearerToken(h)).toBeNull();
    }
    const t = performance.now();
    expect(bearerToken(`bearer ${" \t".repeat(200_000)}\n\n`)).toBeNull();
    expect(performance.now() - t).toBeLessThan(200);
  });

  it("slugs long memory keys fast", async () => {
    const vfs = new LinuxVfsEngine({ workspaceId: "w", sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")), blobs: new MemoryBlobStore() });
    const memory = new AgentMemory(vfs);
    const t = performance.now();
    // Far past PATH_MAX, so it is refused; the point is that it is refused quickly.
    await expect(memory.remember({ tier: "semantic", key: `a${"-/".repeat(100_000)}b`, content: "x" })).rejects.toMatchObject({
      code: "ENAMETOOLONG",
    });
    expect(performance.now() - t).toBeLessThan(1000);
    const edge = await memory.remember({ tier: "semantic", key: "--/Edge Note//--", content: "y" });
    expect(edge.path).toMatch(/\/edge-note[^/]*$/);
  });
});

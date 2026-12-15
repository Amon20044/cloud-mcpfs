import { describe, expect, it } from "vitest";
import { configFromEnv, DEFAULT_MCPFS_CONFIG, MCPFS_ENV_VARS, resolveMcpfsConfig } from "../../src/index.ts";

// DUP-05: the Worker and createSelfHostedMcpfs each turned env vars into config with their own
// copy of the names and default literals. The copies drifted: the SDK read an empty variable as
// an empty branch name, a bad number quietly fell back to the default, and five settings had
// no variable at all.

describe("configFromEnv", () => {
  it("returns nothing for an empty environment, so every default comes from one place", () => {
    expect(configFromEnv({})).toEqual({});
    expect(resolveMcpfsConfig(configFromEnv({}))).toEqual(DEFAULT_MCPFS_CONFIG);
  });

  it("maps every variable to its setting", () => {
    const cfg = resolveMcpfsConfig(
      configFromEnv({
        DEFAULT_BRANCH: "trunk",
        BLOB_KEY_PREFIX: "orgs",
        BLOB_SCOPE: "tenant",
        MAX_FORK_DEPTH: "12",
        INLINE_THRESHOLD_BYTES: "1024",
        CDC_MIN_BYTES: "2048",
        CDC_AVG_BYTES: "8192",
        CDC_MAX_BYTES: "32768",
        HOT_CACHE_BYTES: "0",
        MAX_SYMLINK_DEPTH: "8",
        LOCK_TTL_MS: "1000",
        MAX_LOCK_TTL_MS: "5000",
        GC_GRACE_MS: "250",
        SEARCH_CONCURRENCY: "2",
        MAX_INDEX_BYTES: "4096",
        MEMORY_ROOT_DIR: "/notes",
      }),
    );
    expect(cfg).toMatchObject({
      defaultBranch: "trunk",
      blobKeyPrefix: "orgs",
      blobScope: "tenant",
      maxForkDepth: 12,
      inlineThresholdBytes: 1024,
      cdcMinSize: 2048,
      cdcAvgSize: 8192,
      cdcMaxSize: 32768,
      hotCacheMaxBytes: 0,
      maxSymlinkDepth: 8,
      defaultLockTtlMs: 1000,
      maxLockTtlMs: 5000,
      defaultGcGraceMs: 250,
      maxSearchConcurrency: 2,
      maxIndexBytes: 4096,
    });
    expect(cfg.memory.rootDir).toBe("/notes");
    expect(cfg.memory.episodicDir).toBe("/notes/episodic");
  });

  it("covers every number setting in McpfsConfig", () => {
    const numberKeys = Object.entries(DEFAULT_MCPFS_CONFIG)
      .filter(([, v]) => typeof v === "number")
      .map(([k]) => k)
      .sort();
    const fromEnv = [...new Set(MCPFS_ENV_VARS.filter((v) => v.kind === "count").map((v) => v.key))].sort();
    expect(fromEnv).toEqual(numberKeys);
  });

  it("treats an empty or blank variable as unset", () => {
    expect(configFromEnv({ DEFAULT_BRANCH: "", MAX_FORK_DEPTH: "  ", BLOB_SCOPE: "" })).toEqual({});
  });

  it("lets MCPFS_BRANCH win over DEFAULT_BRANCH", () => {
    expect(configFromEnv({ DEFAULT_BRANCH: "b", MCPFS_BRANCH: "a" })).toEqual({ defaultBranch: "a" });
    expect(configFromEnv({ DEFAULT_BRANCH: "b", MCPFS_BRANCH: "" })).toEqual({ defaultBranch: "b" });
  });

  it.each([["abc"], ["-1"], ["1.5"], ["1e3"], ["99999999999999999999"]])(
    "fails loudly on MAX_FORK_DEPTH=%s instead of using the default",
    (bad) => {
      expect(() => configFromEnv({ MAX_FORK_DEPTH: bad })).toThrow(`MAX_FORK_DEPTH must be a whole number of 0 or more, got '${bad}'`);
    },
  );

  it("rejects an unknown blob scope", () => {
    expect(() => configFromEnv({ BLOB_SCOPE: "global" })).toThrow(RangeError);
  });

  it("ignores values that are not strings, such as Worker bindings", () => {
    expect(configFromEnv({ MCPFS_R2: { get() {} }, MAX_FORK_DEPTH: 5, DEFAULT_BRANCH: "dev" })).toEqual({ defaultBranch: "dev" });
  });
});

describe("resolveMcpfsConfig", () => {
  it("refuses chunk sizes out of order", () => {
    expect(() => resolveMcpfsConfig({ cdcMinSize: 100_000 })).toThrow(/cdcMinSize <= cdcAvgSize <= cdcMaxSize/);
    expect(() => resolveMcpfsConfig({ cdcMaxSize: 1024 })).toThrow(RangeError);
    expect(() => resolveMcpfsConfig({ cdcMinSize: 0, cdcAvgSize: 0, cdcMaxSize: 0 })).toThrow(RangeError);
    expect(resolveMcpfsConfig({ cdcMinSize: 4096, cdcAvgSize: 4096, cdcMaxSize: 4096 }).cdcAvgSize).toBe(4096);
  });
});

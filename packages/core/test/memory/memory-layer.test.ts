import { describe, expect, it, vi } from "vitest";
import { AgentMemory, PosixError, type ActorContext } from "../../src/index.ts";
import { createTestEngine } from "../support/engine.ts";

/**
 * Agent memory is only useful if a note, once remembered, stays what was written: no other
 * note may overwrite it, recall must find it (and only memories) for any agent allowed to
 * read it, and replacing it must leave a provenance trail that is either whole or absent.
 */

function setup() {
  const { vfs } = createTestEngine();
  const mem = new AgentMemory(vfs);
  return { vfs, mem, root: mem.layout.rootDir };
}

function code(err: unknown): string | undefined {
  return err instanceof PosixError ? err.code : undefined;
}

describe("remember never overwrites a different memory (ISS-09)", () => {
  it("keeps both episodic notes that share a slug on the same day", async () => {
    const { vfs, mem } = setup();
    const a = await mem.remember({ tier: "episodic", key: "deploy", content: "first deploy failed on migrations" });
    const b = await mem.remember({ tier: "episodic", key: "deploy", content: "second deploy succeeded" });
    expect(b.path).not.toBe(a.path);
    expect(b.path).toBe(a.path.replace(/\.md$/, "-2.md"));
    expect(await vfs.readText(a.path)).toContain("first deploy failed");
    expect(await vfs.readText(b.path)).toContain("second deploy succeeded");
    expect(a.version).toBe(1);
    expect(b.version).toBe(1);
  });

  it("gives a different key with the same slug its own file", async () => {
    const { vfs, mem } = setup();
    const a = await mem.remember({ tier: "semantic", key: "Rate limits", content: "100 rps per tenant" });
    const b = await mem.remember({ tier: "semantic", key: "rate-limits", content: "burst of 20" });
    expect(b.path).not.toBe(a.path);
    expect(await vfs.readText(a.path)).toContain("100 rps per tenant");
    expect(await vfs.readText(b.path)).toContain("burst of 20");
  });

  it("updates the note that holds the same key instead of adding a copy", async () => {
    const { vfs, mem } = setup();
    const a = await mem.remember({ tier: "semantic", key: "Rate limits", content: "100 rps per tenant" });
    const other = await mem.remember({ tier: "semantic", key: "rate-limits", content: "burst of 20" });
    const again = await mem.remember({ tier: "semantic", key: "rate-limits", content: "burst of 50" });
    expect(again.path).toBe(other.path);
    expect(again.version).toBe(2);
    expect(await vfs.readText(other.path)).toContain("burst of 50");
    expect(await vfs.readText(a.path)).toContain("100 rps per tenant");
    expect(mem.list({ tier: "semantic" })).toHaveLength(2);
  });

  it("loses no note when many agents remember the same episodic slug at once", async () => {
    const { vfs, mem } = setup();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => mem.remember({ tier: "episodic", key: "tick", content: `observation ${i}` })),
    );
    expect(new Set(results.map((r) => r.path)).size).toBe(6);
    const bodies = await Promise.all(results.map((r) => vfs.readText(r.path)));
    for (let i = 0; i < 6; i++) expect(bodies.some((b) => b.includes(`observation ${i}\n`))).toBe(true);
  });
});

describe("recall searches memories only and hides superseded ones (ISS-10)", () => {
  it("does not return files outside the memory tree", async () => {
    const { vfs, mem, root } = setup();
    await vfs.writeFile("/docs/pricing.md", "pricing pricing pricing for the enterprise plan", { createParents: true });
    const kept = await mem.remember({ tier: "semantic", key: "pricing", content: "enterprise pricing is per seat" });
    const result = await mem.recall("enterprise pricing");
    expect(result.hits.map((h) => h.path)).toEqual([kept.path]);
    expect(result.hits.every((h) => h.path.startsWith(`${root}/`))).toBe(true);
  });

  it("walks only the memory tree, however large the rest of the workspace is", async () => {
    const { vfs, mem, root } = setup();
    for (let i = 0; i < 20; i++) await vfs.writeFile(`/src/file-${i}.ts`, `export const v${i} = ${i};`, { createParents: true });
    await mem.remember({ tier: "procedural", key: "release", content: "tag, build, publish" });
    const find = vi.spyOn(vfs, "find");
    await mem.recall("publish");
    expect(find).toHaveBeenCalled();
    for (const call of find.mock.calls) expect(String(call[0]).startsWith(root)).toBe(true);
  });

  it("leaves out a superseded memory unless asked for it", async () => {
    const { mem } = setup();
    const old = await mem.remember({ tier: "semantic", key: "db", content: "the database is PostgreSQL" });
    const sup = await mem.supersede(old.path, { tier: "semantic", key: "db", content: "the database is SQLite in a Durable Object" });
    const current = await mem.recall("database");
    expect(current.hits.map((h) => h.path)).toEqual([sup.newPath]);
    const all = await mem.recall("database", { includeSuperseded: true });
    expect(all.hits.map((h) => h.path).sort()).toEqual([old.path, sup.newPath].sort());
  });

  it("still fills the limit when superseded memories rank first", async () => {
    const { mem } = setup();
    for (let i = 0; i < 3; i++) {
      const old = await mem.remember({ tier: "semantic", key: `fact-${i}`, content: `kiwi kiwi kiwi outdated ${i}` });
      await mem.supersede(old.path, { tier: "semantic", key: `fact-${i}`, content: `kiwi current ${i}` });
    }
    const result = await mem.recall("kiwi", { limit: 3 });
    expect(result.hits).toHaveLength(3);
    expect(result.hits.every((h) => !h.snippet.includes("outdated"))).toBe(true);
  });
});

describe("supersede is one atomic change (ISS-11)", () => {
  it("links both notes in both directions", async () => {
    const { vfs, mem } = setup();
    const old = await mem.remember({ tier: "semantic", key: "db", content: "PostgreSQL" });
    const sup = await mem.supersede(old.path, { tier: "semantic", key: "db", content: "SQLite" });
    expect(sup.newPath).not.toBe(old.path);
    expect(await vfs.readText(old.path)).toContain("PostgreSQL");
    expect(vfs.getXattr(old.path, "memory.superseded_by")).toBe(sup.newPath);
    expect(vfs.getXattr(sup.newPath, "memory.supersedes")).toBe(old.path);
  });

  it("writes nothing when the memory to supersede does not exist", async () => {
    const { vfs, mem, root } = setup();
    const missing = `${root}/semantic/never-written.md`;
    const err = await mem.supersede(missing, { tier: "semantic", key: "db", content: "SQLite" }).catch((e: unknown) => e);
    expect(code(err)).toBe("ENOENT");
    expect(mem.list()).toHaveLength(0);
    expect(() => vfs.stat(mem.pathFor("semantic", "db"))).toThrowError(/ENOENT/);
  });

  it("commits no link when the caller may not tag the old memory", async () => {
    const { vfs, mem, root } = setup();
    await vfs.writeFile("/shared/policy.md", "old policy", { createParents: true });
    const agent: ActorContext = { agent: "jailed", allowedPrefixes: [root] };
    const err = await mem
      .supersede("/shared/policy.md", { tier: "semantic", key: "policy", content: "new policy", actor: agent })
      .catch((e: unknown) => e);
    expect(code(err)).toBe("EACCES");
    expect(mem.list()).toHaveLength(0);
    expect(vfs.getXattr("/shared/policy.md", "memory.superseded_by")).toBeNull();
  });
});

describe("writeFile commits extended attributes with the bytes", () => {
  it("rolls the whole write back when one attribute cannot be set", async () => {
    const { vfs } = setup();
    const err = await vfs
      .writeFile("/a.txt", "hello", { xattrs: [{ name: "user.tag", value: "x" }, { path: "/missing", name: "user.tag", value: "y" }] })
      .catch((e: unknown) => e);
    expect(code(err)).toBe("ENOENT");
    expect(() => vfs.stat("/a.txt")).toThrowError(/ENOENT/);
  });

  it("refuses a bad attribute name before writing anything", async () => {
    const { vfs } = setup();
    const err = await vfs.writeFile("/a.txt", "hello", { xattrs: [{ name: "", value: "x" }] }).catch((e: unknown) => e);
    expect(code(err)).toBe("EINVAL");
    expect(() => vfs.stat("/a.txt")).toThrowError(/ENOENT/);
  });

  it("counts the attributes as part of an idempotent request", async () => {
    const { vfs } = setup();
    await vfs.writeFile("/a.txt", "hello", { idempotencyKey: "k", xattrs: [{ name: "user.tag", value: "one" }] });
    const replay = await vfs.writeFile("/a.txt", "hello", { idempotencyKey: "k", xattrs: [{ name: "user.tag", value: "one" }] });
    expect(replay.version).toBe(1);
    const err = await vfs
      .writeFile("/a.txt", "hello", { idempotencyKey: "k", xattrs: [{ name: "user.tag", value: "two" }] })
      .catch((e: unknown) => e);
    expect(code(err)).toBe("EEXIST");
    expect(vfs.getXattr("/a.txt", "user.tag")).toBe("one");
  });

  it("is undone together with the write by restore", async () => {
    const { vfs } = setup();
    await vfs.writeFile("/a.txt", "v1");
    vfs.snapshot("before");
    await vfs.writeFile("/a.txt", "v2", { xattrs: [{ name: "user.tag", value: "new" }] });
    vfs.restore("before");
    expect(await vfs.readText("/a.txt")).toBe("v1");
    expect(vfs.getXattr("/a.txt", "user.tag")).toBeNull();
  });
});

describe("search and recall for an agent jailed to a prefix (ISS-33)", () => {
  it("recalls memories for an agent allowed only the memory tree", async () => {
    const { vfs, mem, root } = setup();
    await vfs.writeFile("/secret/plan.md", "launch plan: codename falcon", { createParents: true });
    const agent: ActorContext = { agent: "memory-only", allowedPrefixes: [root] };
    const note = await mem.remember({ tier: "semantic", key: "falcon", content: "falcon ships in March", actor: agent });
    const result = await mem.recall("falcon", { actor: agent });
    expect(result.hits.map((h) => h.path)).toEqual([note.path]);
  });

  it("searches only the jail when the search prefix is the whole workspace", async () => {
    const { vfs } = setup();
    await vfs.writeFile("/team/a/notes.md", "falcon notes", { createParents: true });
    await vfs.writeFile("/team/b/notes.md", "falcon secrets", { createParents: true });
    const agent: ActorContext = { agent: "a-only", allowedPrefixes: ["/team/a", "/team/empty-yet"] };
    const result = await vfs.search("falcon", { actor: agent });
    expect(result.hits.map((h) => h.path)).toEqual(["/team/a/notes.md"]);
  });

  it("still refuses a search prefix that lies outside the jail", async () => {
    const { vfs } = setup();
    await vfs.writeFile("/team/b/notes.md", "falcon secrets", { createParents: true });
    const agent: ActorContext = { agent: "a-only", allowedPrefixes: ["/team/a"] };
    const err = await vfs.search("falcon", { actor: agent, pathPrefix: "/team/b" }).catch((e: unknown) => e);
    expect(code(err)).toBe("EACCES");
  });
});

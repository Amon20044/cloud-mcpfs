import { describe, expect, it } from "vitest";
import { PosixError } from "../../src/index.ts";
import { createTestEngine } from "../support/engine.ts";

// ISS-05: the ancestor walk stopped after 128 branches without saying so. A fork of a
// fork of a fork... past that depth lost its oldest ancestors, so files inherited from
// them (and the root directory itself) vanished.

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

async function forkChain(depth: number, config?: { maxForkDepth?: number }) {
  const { vfs } = createTestEngine({ config });
  await vfs.writeFile("/root-file.txt", enc("from main"));
  let prev = "main";
  for (let i = 1; i <= depth; i++) {
    const name = `f${i}`;
    vfs.fork(prev, name);
    prev = name;
  }
  return { vfs, tip: prev };
}

describe("deep fork chains (ISS-05)", () => {
  it("a branch 150 forks deep still sees files from main", async () => {
    const { vfs, tip } = await forkChain(150);
    expect(dec(await vfs.readFile("/root-file.txt", { branch: tip }))).toBe("from main");
    await vfs.writeFile("/tip.txt", enc("tip"), { branch: tip });
    expect(vfs.readdir("/", { branch: tip }).map((e) => e.name).sort()).toEqual(["root-file.txt", "tip.txt"]);
  });

  it("refuses a fork past maxForkDepth instead of truncating history", async () => {
    const { vfs, tip } = await forkChain(5, { maxForkDepth: 5 });
    let err: unknown;
    try {
      vfs.fork(tip, "too-deep");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PosixError);
    expect((err as PosixError).code).toBe("EMLINK");
    expect((err as PosixError).message).toMatch(/maxForkDepth/);
    expect(vfs.listBranches().some((b) => b.name === "too-deep")).toBe(false);
    // Forking from a shallower branch still works.
    vfs.fork("f2", "sibling");
    expect(dec(await vfs.readFile("/root-file.txt", { branch: "sibling" }))).toBe("from main");
  });

  it("a corrupt branch table (parent cycle) fails with EIO instead of looping or truncating", () => {
    const { vfs, sql } = createTestEngine();
    vfs.fork("main", "a");
    vfs.fork("a", "b");
    const ids = new Map(sql.all<{ id: number; name: string }>("SELECT id, name FROM branches").map((r) => [r.name, r.id]));
    sql.run("UPDATE branches SET parent_id = ? WHERE id = ?", ids.get("b")!, ids.get("a")!);
    expect(() => vfs.readdir("/", { branch: "b" })).toThrow(/EIO/);
  });
});

describe("lowering maxForkDepth later", () => {
  it("keeps existing deeper branches readable and only blocks new deep forks", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    const first = createTestEngine({ db });
    await first.vfs.writeFile("/a.txt", enc("a"));
    first.vfs.fork("main", "x1");
    first.vfs.fork("x1", "x2");
    first.vfs.fork("x2", "x3");

    const strict = createTestEngine({ db, config: { maxForkDepth: 1 } });
    expect(dec(await strict.vfs.readFile("/a.txt", { branch: "x3" }))).toBe("a");
    expect(() => strict.vfs.fork("x3", "x4")).toThrow(/EMLINK/);
  });
});

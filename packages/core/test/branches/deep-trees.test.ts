import { describe, expect, it } from "vitest";
import { createTestEngine } from "../support/engine.ts";

// ISS-27: diff, merge and statfs built their view of a branch by walking the directory
// tree recursively with a hardcoded depth cap of 64. Anything nested deeper was missing
// from that view, so diff did not report it, merge did not copy it, and statfs did not
// count it. find had the same cap as its default.

type Vfs = ReturnType<typeof createTestEngine>["vfs"];

function deepDir(vfs: Vfs, depth: number, branch?: string): string {
  let dir = "";
  for (let i = 0; i < depth; i++) dir += `/d${i}`;
  vfs.mkdir(dir, { recursive: true, branch });
  return dir;
}

describe("diff, merge, statfs and find see files deeper than 64 folders (ISS-27)", () => {
  it("diff reports a file added, changed and deleted 100 folders deep", async () => {
    const { vfs } = createTestEngine();
    const dir = deepDir(vfs, 100);
    vfs.snapshot("empty");
    await vfs.writeFile(`${dir}/a.txt`, "one");
    vfs.snapshot("one");
    await vfs.writeFile(`${dir}/a.txt`, "two");
    vfs.snapshot("two");
    vfs.unlink(`${dir}/a.txt`);
    vfs.snapshot("gone");

    expect(vfs.diff("empty", "one")).toEqual([expect.objectContaining({ path: `${dir}/a.txt`, kind: "added" })]);
    expect(vfs.diff("one", "two")).toEqual([expect.objectContaining({ path: `${dir}/a.txt`, kind: "modified" })]);
    expect(vfs.diff("two", "gone")).toEqual([expect.objectContaining({ path: `${dir}/a.txt`, kind: "deleted" })]);
  });

  it("merge copies a deep file from a fork and a deep delete back to main", async () => {
    const { vfs } = createTestEngine();
    const dir = deepDir(vfs, 90);
    await vfs.writeFile(`${dir}/old.txt`, "old");
    vfs.fork("main", "agent");
    await vfs.writeFile(`${dir}/new.txt`, "from agent", { branch: "agent" });
    vfs.unlink(`${dir}/old.txt`, { branch: "agent" });

    const result = await vfs.merge("agent", "main");

    expect(result.ok).toBe(true);
    expect(await vfs.readText(`${dir}/new.txt`)).toBe("from agent");
    expect(() => vfs.stat(`${dir}/old.txt`)).toThrowError(/ENOENT/);
    expect(vfs.diff("main", "agent")).toEqual([]);
  });

  it("merge reports a conflict 80 folders deep instead of missing it", async () => {
    const { vfs } = createTestEngine();
    const dir = deepDir(vfs, 80);
    await vfs.writeFile(`${dir}/shared.txt`, "base");
    vfs.fork("main", "agent");
    await vfs.writeFile(`${dir}/shared.txt`, "main", { branch: "main" });
    await vfs.writeFile(`${dir}/shared.txt`, "agent", { branch: "agent" });

    const result = await vfs.merge("agent", "main");

    expect(result.ok).toBe(false);
    expect(result.conflicts.map((c) => c.path)).toEqual([`${dir}/shared.txt`]);
    expect(await vfs.readText(`${dir}/shared.txt`)).toBe("main");
  });

  it("statfs counts deep files and folders", async () => {
    const { vfs } = createTestEngine();
    const dir = deepDir(vfs, 120);
    await vfs.writeFile(`${dir}/x.bin`, "12345");

    const s = vfs.statfs();

    expect(s.files).toBe(1);
    expect(s.directories).toBe(121);
    expect(s.logicalBytes).toBe(5);
  });

  it("find with no maxDepth reaches the bottom of a 300-folder tree, and maxDepth still limits it", async () => {
    const { vfs } = createTestEngine();
    const dir = deepDir(vfs, 300);
    await vfs.writeFile(`${dir}/bottom.txt`, "here");

    expect(vfs.find("/", { pattern: "**/bottom.txt" }).map((d) => d.path)).toEqual([`${dir}/bottom.txt`]);
    expect(vfs.find("/", { maxDepth: 2 }).map((d) => d.path)).toEqual(["/d0", "/d0/d1", "/d0/d1/d2"]);
  });

  it("keeps the overlay rules on deep paths: a fork sees its own deletes and main's older files", async () => {
    const { vfs } = createTestEngine();
    const dir = deepDir(vfs, 70);
    await vfs.writeFile(`${dir}/keep.txt`, "k");
    await vfs.writeFile(`${dir}/drop.txt`, "d");
    vfs.fork("main", "agent");
    vfs.unlink(`${dir}/drop.txt`, { branch: "agent" });
    await vfs.writeFile(`${dir}/later.txt`, "main only", { branch: "main" });

    expect(vfs.diff("agent", "main").map((e) => [e.path, e.kind])).toEqual([
      [`${dir}/drop.txt`, "added"],
      [`${dir}/later.txt`, "added"],
    ]);
  });
});

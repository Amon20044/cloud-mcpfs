import { describe, expect, it } from "vitest";
import { resolveInsertPoint, resolveLineRange } from "../../src/index.ts";
import { createTestEngine } from "../support/engine.ts";

// DUP-07: editLines, deleteLines, copyLines and moveLines each checked line ranges their own
// way. copyLines did not check at all, so a range past the end copied an empty text and, in
// overwrite mode, emptied the destination; a cross-file moveLines then failed only after that.
// A NaN line number slipped past every check and edited the top of the file.

const THREE = "a\nb\nc\n";
const W = { path: "/f", syscall: "test" };

async function engineWith(files: Record<string, string>) {
  const { vfs } = createTestEngine();
  for (const [path, text] of Object.entries(files)) await vfs.writeFile(path, text, { createParents: true });
  return vfs;
}

describe("resolveLineRange", () => {
  it("in lines mode, names at least one existing line", () => {
    expect(resolveLineRange(3, 1, 3, "lines", W)).toEqual({ start: 1, end: 3, count: 3 });
    expect(resolveLineRange(3, 2, 99, "lines", W)).toEqual({ start: 2, end: 3, count: 2 });
    expect(resolveLineRange(3, 0, 1, "lines", W)).toEqual({ start: 1, end: 1, count: 1 });
    expect(resolveLineRange(3, 1.9, 2.9, "lines", W)).toEqual({ start: 1, end: 2, count: 2 });
    expect(() => resolveLineRange(3, 4, 4, "lines", W)).toThrow("EINVAL: invalid line range 4..4 (file has 3 lines)");
    expect(() => resolveLineRange(3, 2, 1, "lines", W)).toThrow(/^EINVAL/);
    expect(() => resolveLineRange(0, 1, 1, "lines", W)).toThrow(/file has 0 lines/);
    expect(() => resolveLineRange(1, 2, 2, "lines", W)).toThrow(/file has 1 line\)/);
  });

  it("in gap mode, may be empty or start just past the end", () => {
    expect(resolveLineRange(3, 4, 3, "gap", W)).toEqual({ start: 4, end: 3, count: 0 });
    expect(resolveLineRange(3, 2, 1, "gap", W)).toEqual({ start: 2, end: 1, count: 0 });
    expect(resolveLineRange(0, 1, 0, "gap", W)).toEqual({ start: 1, end: 0, count: 0 });
    expect(() => resolveLineRange(3, 5, 5, "gap", W)).toThrow(/^EINVAL/);
    expect(() => resolveLineRange(3, 3, 1, "gap", W)).toThrow(/^EINVAL/);
  });

  it("rejects line numbers that are not numbers", () => {
    expect(() => resolveLineRange(3, Number.NaN, 2, "lines", W)).toThrow(/^EINVAL/);
    expect(() => resolveLineRange(3, 1, Number.POSITIVE_INFINITY, "gap", W)).toThrow(/^EINVAL/);
    expect(() => resolveInsertPoint(3, Number.NaN, W)).toThrow(/^EINVAL/);
    expect(resolveInsertPoint(3, 99, W)).toBe(3);
    expect(resolveInsertPoint(3, -1, W)).toBe(0);
  });
});

describe("one range check across the line editors", () => {
  it("every editor reports the same error for the same missing lines", async () => {
    const vfs = await engineWith({ "/f": THREE, "/g": THREE });
    const message = "EINVAL: invalid line range 9..9 (file has 3 lines)";
    await expect(vfs.deleteLines("/f", { startLine: 9, endLine: 9 })).rejects.toThrow(message);
    await expect(vfs.copyLines("/f", "/g", { startLine: 9, endLine: 9 })).rejects.toThrow(message);
    await expect(vfs.moveLines("/f", "/f", { startLine: 9, endLine: 9 })).rejects.toThrow(message);
    await expect(vfs.moveLines("/f", "/g", { startLine: 9, endLine: 9 })).rejects.toThrow(message);
    await expect(vfs.editLines("/f", { startLine: 9, endLine: 9, replacement: "x" })).rejects.toThrow(message);
  });

  it("copyLines past the end leaves the destination as it was", async () => {
    const vfs = await engineWith({ "/f": THREE, "/g": "keep me\n" });
    for (const insertMode of ["overwrite", "append", "insert"] as const) {
      await expect(vfs.copyLines("/f", "/g", { startLine: 4, endLine: 9, insertMode })).rejects.toThrow(/^EINVAL/);
    }
    expect(await vfs.readText("/g")).toBe("keep me\n");
    expect(vfs.stat("/g").version).toBe(1);
  });

  it("a cross-file moveLines past the end changes neither file", async () => {
    const vfs = await engineWith({ "/f": THREE, "/g": "keep me\n" });
    await expect(vfs.moveLines("/f", "/g", { startLine: 4, endLine: 4 })).rejects.toThrow(/^EINVAL/);
    expect(await vfs.readText("/f")).toBe(THREE);
    expect(await vfs.readText("/g")).toBe("keep me\n");
  });

  it("deleteLines needs at least one line to delete", async () => {
    const vfs = await engineWith({ "/f": THREE });
    await expect(vfs.deleteLines("/f", { startLine: 4, endLine: 4 })).rejects.toThrow(/^EINVAL/);
    await expect(vfs.deleteLines("/f", { startLine: 2, endLine: 1 })).rejects.toThrow(/^EINVAL/);
    expect(await vfs.deleteLines("/f", { startLine: 2, endLine: 9 })).toMatchObject({ deletedLines: 2 });
    expect(await vfs.readText("/f")).toBe("a\n");
  });

  it("editLines still inserts through an empty range", async () => {
    const vfs = await engineWith({ "/f": THREE });
    await vfs.editLines("/f", { startLine: 4, endLine: 3, replacement: "d" });
    await vfs.editLines("/f", { startLine: 1, endLine: 0, replacement: "top" });
    expect(await vfs.readText("/f")).toBe("top\na\nb\nc\nd\n");
  });

  it("a NaN line number fails instead of editing the top of the file", async () => {
    const vfs = await engineWith({ "/f": THREE });
    await expect(vfs.editLines("/f", { startLine: Number.NaN, endLine: 1, replacement: "x" })).rejects.toThrow(/^EINVAL/);
    await expect(vfs.insertLines("/f", { afterLine: Number.NaN, content: "x" })).rejects.toThrow(/^EINVAL/);
    await expect(vfs.copyLines("/f", "/g", { startLine: 1, endLine: Number.NaN })).rejects.toThrow(/^EINVAL/);
    expect(await vfs.readText("/f")).toBe(THREE);
    expect(() => vfs.stat("/g")).toThrow(/^ENOENT/);
  });

  it("moveLines within a file cannot move lines inside themselves, like ed's m", async () => {
    const vfs = await engineWith({ "/f": "1\n2\n3\n4\n5\n6\n" });
    await expect(
      vfs.moveLines("/f", "/f", { startLine: 2, endLine: 4, insertMode: "insert", insertAfterLine: 3 }),
    ).rejects.toThrow(/inside the range/);
    expect(await vfs.readText("/f")).toBe("1\n2\n3\n4\n5\n6\n");
    await vfs.moveLines("/f", "/f", { startLine: 2, endLine: 3, insertMode: "insert", insertAfterLine: 5 });
    expect(await vfs.readText("/f")).toBe("1\n4\n5\n2\n3\n6\n");
    await vfs.moveLines("/f", "/f", { startLine: 5, endLine: 6, insertMode: "insert", insertAfterLine: 0 });
    expect(await vfs.readText("/f")).toBe("3\n6\n1\n4\n5\n2\n");
  });
});

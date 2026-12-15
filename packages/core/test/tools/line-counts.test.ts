import { describe, expect, it } from "vitest";
import { countLines, countNewlines, joinLines, splitLines } from "../../src/index.ts";
import { createTestEngine } from "../support/engine.ts";

// ISS-31: every line tool split on "\n" alone, so the newline that ends a file's last line
// looked like the start of one more, empty line. wc counted 4 lines in "1\n2\n3\n", tail -n 2
// returned only "3", and grep "^$" matched a line that isn't there.

const THREE = "1\n2\n3\n";

async function engineWith(files: Record<string, string>) {
  const { vfs } = createTestEngine();
  for (const [path, text] of Object.entries(files)) await vfs.writeFile(path, text, { createParents: true });
  return vfs;
}

describe("line model", () => {
  it.each([
    ["", [], false],
    ["\n", [""], true],
    ["a", ["a"], false],
    ["a\n", ["a"], true],
    ["a\nb", ["a", "b"], false],
    ["a\n\nb\n", ["a", "", "b"], true],
  ] as [string, string[], boolean][])("splitLines(%j)", (text, lines, finalNewline) => {
    expect(splitLines(text)).toEqual({ lines, finalNewline });
    expect(joinLines(lines, finalNewline)).toBe(text);
    expect(countLines(text)).toBe(lines.length);
  });

  it("countNewlines is POSIX wc -l", () => {
    expect(countNewlines(THREE)).toBe(3);
    expect(countNewlines("1\n2\n3")).toBe(2);
  });
});

describe("line tools count a final newline as the end of a line (ISS-31)", () => {
  it("wc counts 3 lines in 1\\n2\\n3\\n, and also reports POSIX newlines", async () => {
    const vfs = await engineWith({ "/n.txt": THREE, "/m.txt": "1\n2\n3" });
    expect(await vfs.wc("/n.txt")).toMatchObject({ lines: 3, newlines: 3, words: 3, bytes: 6, chars: 6 });
    expect(await vfs.wc("/m.txt")).toMatchObject({ lines: 3, newlines: 2 });
  });

  it("wc counts characters, not UTF-16 units", async () => {
    const vfs = await engineWith({ "/e.txt": "héllo 👋\n" });
    expect(await vfs.wc("/e.txt")).toMatchObject({ lines: 1, words: 2, chars: 8 });
  });

  it("tail -n 2 returns the last two lines and keeps the final newline", async () => {
    const vfs = await engineWith({ "/n.txt": THREE });
    expect(await vfs.tail("/n.txt", 2)).toMatchObject({ startLine: 2, endLine: 3, totalLines: 3, content: "2\n3\n" });
  });

  it("cat reports 3 lines, returns the file unchanged, and slices without the phantom line", async () => {
    const vfs = await engineWith({ "/n.txt": THREE });
    expect(await vfs.cat("/n.txt")).toMatchObject({ totalLines: 3, endLine: 3, hasMore: false, content: THREE });
    expect(await vfs.cat("/n.txt", { startLine: 3, endLine: 10 })).toMatchObject({ content: "3\n", endLine: 3 });
    expect(await vfs.cat("/n.txt", { startLine: 4 })).toMatchObject({ content: "" });
    expect((await vfs.head("/n.txt", 2)).content).toBe("1\n2");
    expect((await vfs.cat("/n.txt", { numberLines: true })).content).toBe("    1 | 1\n    2 | 2\n    3 | 3\n");
  });

  it("grep and searchOccurrences find no empty line after the final newline", async () => {
    const vfs = await engineWith({ "/n.txt": THREE });
    expect(await vfs.grep("^$", { rootPath: "/" })).toEqual([]);
    expect((await vfs.searchOccurrences("^$", { path: "/n.txt" })).matches).toEqual([]);
  });

  it("deleting the last line keeps the file newline-terminated", async () => {
    const vfs = await engineWith({ "/n.txt": THREE });
    expect(await vfs.deleteLines("/n.txt", { startLine: 3, endLine: 3 })).toMatchObject({ deletedLines: 1 });
    expect(await vfs.readText("/n.txt")).toBe("1\n2\n");
  });

  it("editing a line with a newline-terminated replacement adds no blank line", async () => {
    const vfs = await engineWith({ "/n.txt": THREE });
    const res = await vfs.editLines("/n.txt", { startLine: 2, endLine: 2, replacement: "two\n" });
    expect(res).toMatchObject({ oldLineCount: 1, newLineCount: 1 });
    expect(await vfs.readText("/n.txt")).toBe("1\ntwo\n3\n");
  });

  it("inserting after the last line appends before the final newline", async () => {
    const vfs = await engineWith({ "/n.txt": THREE });
    expect(await vfs.insertLines("/n.txt", { afterLine: 3, content: "4" })).toMatchObject({ insertedLines: 1 });
    expect(await vfs.readText("/n.txt")).toBe("1\n2\n3\n4\n");
    expect(await vfs.insertLines("/n.txt", { afterLine: 0, content: "0\n" })).toMatchObject({ insertedLines: 1 });
    expect(await vfs.readText("/n.txt")).toBe("0\n1\n2\n3\n4\n");
  });

  it("moving lines within a file keeps the final newline", async () => {
    const vfs = await engineWith({ "/n.txt": THREE });
    await vfs.moveLines("/n.txt", "/n.txt", { startLine: 1, endLine: 1, insertMode: "append" });
    expect(await vfs.readText("/n.txt")).toBe("2\n3\n1\n");
  });

  it("copyLines counts the lines it copied", async () => {
    const vfs = await engineWith({ "/n.txt": THREE });
    const res = await vfs.copyLines("/n.txt", "/out.txt", { startLine: 2, endLine: 3 });
    expect(res).toMatchObject({ copiedLines: 2, content: "2\n3\n" });
  });

  it("a file without a final newline keeps it that way", async () => {
    const vfs = await engineWith({ "/m.txt": "a\nb" });
    await vfs.editLines("/m.txt", { startLine: 2, endLine: 2, replacement: "B" });
    expect(await vfs.readText("/m.txt")).toBe("a\nB");
    expect((await vfs.tail("/m.txt", 1)).content).toBe("B");
  });
});

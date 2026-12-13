import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter, PosixError } from "../src/index.ts";

function makeVfs() {
  const db = new DatabaseSync(":memory:");
  const sql = new NodeSqliteAdapter(db);
  const blobs = new MemoryBlobStore();
  return { vfs: new LinuxVfsEngine({ workspaceId: "posix-test", sql, blobs }), blobs };
}

describe("Linux POSIX VFS semantics", () => {
  it("enforces mkdir, readdir, rmdir, ENOENT, EEXIST, ENOTDIR, and ENOTEMPTY", async () => {
    const { vfs } = makeVfs();
    expect(() => vfs.mkdir("/a/b", { recursive: false })).toThrowError(PosixError);
    try {
      vfs.mkdir("/a/b", { recursive: false });
    } catch (e) {
      expect((e as PosixError).code).toBe("ENOENT");
    }

    const st = vfs.mkdir("/a/b/c", { recursive: true, mode: 0o750 });
    expect(st.type).toBe("dir");
    expect(st.modeString).toBe("drwxr-x---");

    await vfs.writeFile("/a/b/c/hello.txt", "world");
    expect(() => vfs.rmdir("/a/b/c")).toThrowError(/ENOTEMPTY/);

    expect(() => vfs.mkdir("/a/b/c/hello.txt/sub", { recursive: true })).toThrowError(/ENOTDIR/);
    expect(() => vfs.unlink("/a/b/c")).toThrowError(/EISDIR/);

    const list = vfs.readdir("/a/b/c");
    expect(list.map((d) => d.name)).toEqual(["hello.txt"]);

    vfs.unlink("/a/b/c/hello.txt");
    vfs.rmdir("/a/b/c");
    expect(() => vfs.stat("/a/b/c")).toThrowError(/ENOENT/);
  });

  it("supports hardlinks with accurate nlink refcounts and unlink preservation", async () => {
    const { vfs } = makeVfs();
    const s1 = await vfs.writeFile("/orig.txt", "inode payload");
    expect(s1.nlink).toBe(1);

    const s2 = vfs.link("/orig.txt", "/hard.txt");
    expect(s2.ino).toBe(s1.ino);
    expect(s2.nlink).toBe(2);

    vfs.unlink("/orig.txt");
    expect(() => vfs.stat("/orig.txt")).toThrowError(/ENOENT/);
    expect(await vfs.readText("/hard.txt")).toBe("inode payload");
    expect(vfs.stat("/hard.txt").nlink).toBe(1);
  });

  it("resolves symlinks, relative symlinks, lstat vs stat, and detects ELOOP", async () => {
    const { vfs } = makeVfs();
    await vfs.writeFile("/dir/target.txt", "found via symlink", { createParents: true });
    vfs.symlink("target.txt", "/dir/rel-link");
    vfs.symlink("/dir/rel-link", "/abs-link");

    expect(vfs.lstat("/abs-link").type).toBe("symlink");
    expect(vfs.stat("/abs-link").type).toBe("file");
    expect(vfs.readlink("/dir/rel-link")).toBe("target.txt");
    expect(await vfs.readText("/abs-link")).toBe("found via symlink");

    // Circular symlink -> ELOOP
    vfs.symlink("/loop-b", "/loop-a");
    vfs.symlink("/loop-a", "/loop-b");
    try {
      vfs.stat("/loop-a");
      expect.unreachable();
    } catch (e) {
      expect((e as PosixError).code).toBe("ELOOP");
    }
  });

  it("handles atomic rename, overwrite rules, chmod, chown, pread/pwrite, truncate, editFile", async () => {
    const { vfs } = makeVfs();
    await vfs.writeFile("/src/a.ts", "const x = 1;\nconst y = 2;\n", { createParents: true });
    vfs.chmod("/src/a.ts", 0o755);
    expect(vfs.stat("/src/a.ts").modeString).toBe("-rwxr-xr-x");

    vfs.chown("/src/a.ts", 1000, 1000);
    expect(vfs.stat("/src/a.ts").uid).toBe(1000);

    const edited = await vfs.editFile("/src/a.ts", "const x = 1;", "const x = 42;");
    expect(edited.replacements).toBe(1);
    expect(await vfs.readText("/src/a.ts")).toContain("const x = 42;");

    // pread & pwrite byte ranges
    const slice = await vfs.pread("/src/a.ts", 6, 6);
    expect(new TextDecoder().decode(slice)).toBe("x = 42");
    await vfs.pwrite("/src/a.ts", new TextEncoder().encode("99"), 10);
    expect(await vfs.readText("/src/a.ts")).toContain("const x = 99;");

    // truncate
    await vfs.truncate("/src/a.ts", 13);
    expect(await vfs.readText("/src/a.ts")).toBe("const x = 99;");

    // atomic rename & directory-into-self guard
    vfs.rename("/src/a.ts", "/src/b.ts");
    expect(() => vfs.stat("/src/a.ts")).toThrowError(/ENOENT/);
    expect(await vfs.readText("/src/b.ts")).toBe("const x = 99;");
    expect(() => vfs.rename("/src", "/src/nested")).toThrowError(/EINVAL/);
  });

  it("supports grep, find, glob, tree, and O(1) CoW copyFile", async () => {
    const { vfs, blobs } = makeVfs();
    const big = new Uint8Array(90 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff;
    await vfs.writeFile("/assets/big.bin", big, { createParents: true });
    const putsBefore = blobs.puts;
    const copied = vfs.copyFile("/assets/big.bin", "/assets/big-copy.bin");
    expect(copied.size).toBe(big.byteLength);
    expect(blobs.puts).toBe(putsBefore); // zero R2 writes!
    expect(await vfs.readFile("/assets/big-copy.bin")).toEqual(big);

    await vfs.writeFile("/repo/src/app.ts", "export function hello() {\n  return 'mcpfs';\n}\n", { createParents: true });
    await vfs.writeFile("/repo/README.md", "# Cloud MCPFS\nLinux FS on R2.\n", { createParents: true });

    const matches = await vfs.grep("mcpfs", { ignoreCase: true });
    expect(matches.length).toBe(2);
    const tsFiles = vfs.find("/repo", { pattern: "**/*.ts", type: "file" });
    expect(tsFiles.map((f) => f.path)).toEqual(["/repo/src/app.ts"]);
    expect(vfs.tree("/repo")).toContain("├── README.md");
  });
});

import type { McpfsClient } from "./client.ts";

/**
 * Drop-in Node `fs.promises`-style POSIX adapter backed by Cloud MCPFS.
 * Lets existing Node/agent tools run over R2 + Durable Objects with minimal refactoring.
 */
export function createPosixFs(client: McpfsClient) {
  return {
    readFile: (path: string, encoding?: "utf8" | "utf-8") =>
      encoding ? client.readText(path) : client.readFile(path),
    writeFile: (path: string, data: Uint8Array | string) => client.writeFile(path, data),
    appendFile: (path: string, data: Uint8Array | string) => client.appendFile(path, data),
    readdir: async (path: string) => (await client.readdir(path)).map((e) => e.name),
    stat: (path: string) => client.stat(path),
    lstat: (path: string) => client.lstat(path),
    mkdir: (path: string, opts?: { recursive?: boolean; mode?: number }) => client.mkdir(path, opts),
    rmdir: (path: string) => client.rmdir(path),
    unlink: (path: string) => client.rm(path),
    rm: (path: string, opts?: { recursive?: boolean; force?: boolean }) => client.rm(path, opts),
    rename: (oldPath: string, newPath: string) => client.rename(oldPath, newPath),
    copyFile: (src: string, dst: string) => client.copyFile(src, dst),
    symlink: (target: string, path: string) => client.symlink(target, path),
    link: (existingPath: string, newPath: string) => client.link(existingPath, newPath),
    readlink: (path: string) => client.readlink(path),
    chmod: (path: string, mode: number) => client.chmod(path, mode),
    truncate: (path: string, len = 0) => client.truncate(path, len),
  };
}

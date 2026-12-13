import { basename, dirname, joinPath, normalizePath } from "./path.ts";
import { isDir, PosixError, type ActorContext } from "./posix.ts";
import type { LinuxVfsEngine } from "./vfs.ts";

/**
 * Session-scoped POSIX working directory & directory stack (`pwd`, `cd`, `pushd`, `popd`, `dirs`).
 *
 * Strictly isolated per agent session so multiple concurrent agents sharing the same
 * workspace never mutate each other's working directory.
 */
export class SessionNavigator {
  private readonly vfs: LinuxVfsEngine;
  private readonly branch: string;
  private readonly actor?: ActorContext;
  private currentDir: string;
  private readonly stack: string[] = [];

  constructor(
    vfs: LinuxVfsEngine,
    opts?: { cwd?: string; branch?: string; actor?: ActorContext },
  ) {
    this.vfs = vfs;
    this.branch = opts?.branch ?? vfs.config.defaultBranch;
    this.actor = opts?.actor;
    this.currentDir = normalizePath(opts?.cwd ?? "/");
  }

  /** Return the session's current working directory (`pwd`). */
  pwd(): string {
    return this.currentDir;
  }

  /** Resolve a relative or absolute path against this session's `cwd`. */
  resolve(inputPath: string): string {
    if (!inputPath || inputPath === ".") return this.currentDir;
    if (inputPath.startsWith("/")) return normalizePath(inputPath);
    return normalizePath(joinPath(this.currentDir, inputPath));
  }

  /** Change this session's working directory (`cd`), validating that target is a live directory. */
  cd(targetPath: string): string {
    const resolved = this.resolve(targetPath);
    const st = this.vfs.stat(resolved, { branch: this.branch, actor: this.actor });
    if (!isDir(st.mode)) {
      throw new PosixError("ENOTDIR", "not a directory", { path: resolved, syscall: "chdir" });
    }
    this.currentDir = resolved;
    return this.currentDir;
  }

  /** Push current directory onto the session stack and move into `targetPath` (`pushd`). */
  pushd(targetPath: string): string[] {
    const prev = this.currentDir;
    this.cd(targetPath);
    this.stack.push(prev);
    return this.dirs();
  }

  /** Pop the top directory from the session stack and return to it (`popd`). */
  popd(): string {
    if (this.stack.length === 0) {
      throw new PosixError("EINVAL", "directory stack is empty", { syscall: "popd" });
    }
    const next = this.stack.pop()!;
    this.currentDir = next;
    return this.currentDir;
  }

  /** Inspect the directory stack with current working directory at index 0 (`dirs`). */
  dirs(): string[] {
    return [this.currentDir, ...[...this.stack].reverse()];
  }

  /** Helper utilities mirroring Linux `dirname` / `basename` relative to session `cwd`. */
  dirname(p: string): string {
    return dirname(this.resolve(p));
  }

  basename(p: string): string {
    return basename(this.resolve(p));
  }
}

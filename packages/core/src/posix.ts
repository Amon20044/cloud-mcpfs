/**
 * Linux / POSIX VFS constants, errno definitions, and filesystem types.
 * Mirrors <sys/stat.h> and <errno.h> so MCPFS exposes authentic Linux semantics
 * across MCP, the SDK, the CLI, and FUSE mounts.
 */

export const S_IFMT = 0o170000;
export const S_IFREG = 0o100000; // Regular file
export const S_IFDIR = 0o040000; // Directory
export const S_IFLNK = 0o120000; // Symbolic link

export const S_IRWXU = 0o700;
export const S_IRUSR = 0o400;
export const S_IWUSR = 0o200;
export const S_IXUSR = 0o100;
export const S_IRWXG = 0o070;
export const S_IRGRP = 0o040;
export const S_IWGRP = 0o020;
export const S_IXGRP = 0o010;
export const S_IRWXO = 0o007;
export const S_IROTH = 0o004;
export const S_IWOTH = 0o002;
export const S_IXOTH = 0o001;

export const DEFAULT_FILE_MODE = S_IFREG | 0o644;
export const DEFAULT_DIR_MODE = S_IFDIR | 0o755;
export const DEFAULT_LINK_MODE = S_IFLNK | 0o777;

export const NAME_MAX = 255;
export const PATH_MAX = 4096;
export const SYMLOOP_MAX = 40;
export const INLINE_THRESHOLD_BYTES = 16 * 1024; // 16 KiB inline in SQLite, larger chunked to R2 CAS

export type FileType = "file" | "dir" | "symlink";

export function fileTypeOf(mode: number): FileType {
  const t = mode & S_IFMT;
  if (t === S_IFDIR) return "dir";
  if (t === S_IFLNK) return "symlink";
  return "file";
}

export const isDir = (mode: number): boolean => (mode & S_IFMT) === S_IFDIR;
export const isFile = (mode: number): boolean => (mode & S_IFMT) === S_IFREG;
export const isSymlink = (mode: number): boolean => (mode & S_IFMT) === S_IFLNK;

/** Render Linux `ls -l` mode string (e.g. `drwxr-xr-x`, `-rw-r--r--`, `lrwxrwxrwx`). */
export function formatMode(mode: number): string {
  const lead = isDir(mode) ? "d" : isSymlink(mode) ? "l" : "-";
  const bits = [
    mode & S_IRUSR ? "r" : "-",
    mode & S_IWUSR ? "w" : "-",
    mode & S_IXUSR ? "x" : "-",
    mode & S_IRGRP ? "r" : "-",
    mode & S_IWGRP ? "w" : "-",
    mode & S_IXGRP ? "x" : "-",
    mode & S_IROTH ? "r" : "-",
    mode & S_IWOTH ? "w" : "-",
    mode & S_IXOTH ? "x" : "-",
  ];
  return lead + bits.join("");
}

export type PosixCode =
  | "ENOENT"
  | "EIO"
  | "EEXIST"
  | "ENOTDIR"
  | "EISDIR"
  | "ENOTEMPTY"
  | "EACCES"
  | "EINVAL"
  | "ELOOP"
  | "EAGAIN"
  | "EBADF"
  | "EXDEV"
  | "ENAMETOOLONG"
  | "ENOSPC"
  | "EROFS"
  | "EMLINK";

export const POSIX_ERRNO: Record<PosixCode, number> = {
  ENOENT: 2,
  EIO: 5,
  EBADF: 9,
  EAGAIN: 11,
  EACCES: 13,
  EEXIST: 17,
  EXDEV: 18,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  ENOSPC: 28,
  EROFS: 30,
  EMLINK: 31,
  ENAMETOOLONG: 36,
  ENOTEMPTY: 39,
  ELOOP: 40,
};

export const POSIX_HTTP_STATUS: Record<PosixCode, number> = {
  ENOENT: 404,
  EIO: 500,
  EBADF: 400,
  EAGAIN: 409,
  EACCES: 403,
  EEXIST: 409,
  EXDEV: 400,
  ENOTDIR: 400,
  EISDIR: 400,
  EINVAL: 400,
  ENOSPC: 507,
  EROFS: 403,
  EMLINK: 409,
  ENAMETOOLONG: 400,
  ENOTEMPTY: 409,
  ELOOP: 400,
};

export class PosixError extends Error {
  readonly code: PosixCode;
  readonly errno: number;
  readonly httpStatus: number;
  readonly path?: string;
  readonly syscall?: string;

  constructor(code: PosixCode, message: string, opts?: { path?: string; syscall?: string }) {
    super(`${code}: ${message}${opts?.path ? ` '${opts.path}'` : ""}`);
    this.name = "PosixError";
    this.code = code;
    this.errno = POSIX_ERRNO[code];
    this.httpStatus = POSIX_HTTP_STATUS[code];
    this.path = opts?.path;
    this.syscall = opts?.syscall;
  }

  toJSON() {
    return {
      error: this.message,
      code: this.code,
      errno: this.errno,
      path: this.path,
      syscall: this.syscall,
    };
  }
}

export interface Stat {
  ino: number;
  mode: number;
  modeString: string;
  type: FileType;
  size: number;
  nlink: number;
  uid: number;
  gid: number;
  version: number;
  contentHash: string | null;
  storage: "inline" | "cas" | "none";
  chunkCount: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface Dirent {
  name: string;
  path: string;
  ino: number;
  type: FileType;
  mode: number;
  modeString: string;
  size: number;
  mtimeMs: number;
  version: number;
}

export interface StatFs {
  workspace: string;
  branch: string;
  branches: number;
  snapshots: number;
  files: number;
  directories: number;
  symlinks: number;
  logicalBytes: number;
  inlineBytes: number;
  physicalCasBytes: number;
  uniqueBlobs: number;
  totalLogicalAllBranches: number;
  dedupSavingsBytes: number;
  dedupSavingsPct: number;
  headSeq: number;
}

export interface BranchInfo {
  id: number;
  name: string;
  parentBranch: string | null;
  baseSeq: number;
  headSeq: number;
  createdAtMs: number;
  createdBy: string;
}

export interface SnapshotInfo {
  name: string;
  branch: string;
  seq: number;
  message: string;
  createdAtMs: number;
  createdBy: string;
}

export interface DiffEntry {
  path: string;
  kind: "added" | "modified" | "deleted" | "type_changed";
  baseHash: string | null;
  targetHash: string | null;
  baseSize: number | null;
  targetSize: number | null;
}

export interface MergeConflict {
  path: string;
  baseHash: string | null;
  sourceHash: string | null;
  targetHash: string | null;
}

export interface MergeResult {
  ok: boolean;
  source: string;
  target: string;
  applied: number;
  conflicts: MergeConflict[];
}

export interface GrepMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

export interface LockInfo {
  path: string;
  branch: string;
  mode: "shared" | "exclusive";
  holder: string;
  expiresAtMs: number;
}

export interface AuditEvent {
  id: number;
  tsMs: number;
  agent: string;
  branch: string;
  op: string;
  path: string;
  detail: string | null;
}

export interface WatchEvent {
  seq: number;
  tsMs: number;
  workspace: string;
  branch: string;
  event: "CREATE" | "MODIFY" | "DELETE" | "RENAME" | "CHMOD" | "FORK" | "SNAPSHOT" | "RESTORE" | "MERGE";
  path: string;
  targetPath?: string;
  agent: string;
}

export interface GcReport {
  scannedBlobs: number;
  liveBlobs: number;
  deletedBlobs: number;
  reclaimedBytes: number;
  skippedGraceBlobs: number;
  /**
   * Garbage chunks stored under a shared (tenant-wide) key. gc unregisters them in this
   * workspace but leaves the object, because other workspaces may still use it.
   */
  releasedSharedBlobs?: number;
}

export interface ActorContext {
  agent: string;
  uid?: number;
  gid?: number;
  scopes?: ("read" | "write" | "admin")[];
  allowedPrefixes?: string[];
  allowedBranches?: string[];
}

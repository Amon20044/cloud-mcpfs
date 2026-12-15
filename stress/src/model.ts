/**
 * The reference model: what the filesystem *should* contain after every operation.
 * It is deliberately naive (a Map of path -> node per branch) so it is easy to trust.
 */

export type ModelNode = { kind: "dir" } | { kind: "file"; data: Uint8Array };

export function parentOf(path: string): string {
  if (path === "/") return "/";
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

export function depthOf(path: string): number {
  return path === "/" ? 0 : path.split("/").length - 1;
}

export function isUnder(path: string, dir: string): boolean {
  return dir === "/" ? path !== "/" : path.startsWith(dir + "/");
}

export class FsModel {
  readonly nodes = new Map<string, ModelNode>([["/", { kind: "dir" }]]);

  clone(): FsModel {
    const m = new FsModel();
    for (const [p, n] of this.nodes) m.nodes.set(p, n.kind === "file" ? { kind: "file", data: n.data } : n);
    return m;
  }

  get(path: string): ModelNode | undefined {
    return this.nodes.get(path);
  }

  isDir(path: string): boolean {
    return this.nodes.get(path)?.kind === "dir";
  }

  isFile(path: string): boolean {
    return this.nodes.get(path)?.kind === "file";
  }

  dirs(): string[] {
    return [...this.nodes].filter(([, n]) => n.kind === "dir").map(([p]) => p);
  }

  files(): string[] {
    return [...this.nodes].filter(([, n]) => n.kind === "file").map(([p]) => p);
  }

  children(dir: string): string[] {
    const out: string[] = [];
    for (const p of this.nodes.keys()) if (p !== "/" && parentOf(p) === dir) out.push(p);
    return out.sort();
  }

  /** mkdir -p */
  mkdirp(path: string): void {
    const parts = path.split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
      cur += "/" + part;
      if (!this.nodes.has(cur)) this.nodes.set(cur, { kind: "dir" });
    }
  }

  write(path: string, data: Uint8Array): void {
    this.nodes.set(path, { kind: "file", data });
  }

  remove(path: string): void {
    this.nodes.delete(path);
    for (const p of [...this.nodes.keys()]) if (isUnder(p, path)) this.nodes.delete(p);
  }

  rename(from: string, to: string): void {
    const moved: [string, ModelNode][] = [];
    for (const [p, n] of this.nodes) {
      if (p === from) moved.push([to, n]);
      else if (isUnder(p, from)) moved.push([to + p.slice(from.length), n]);
    }
    this.remove(from);
    for (const [p, n] of moved) this.nodes.set(p, n);
  }
}

export interface SnapshotModel {
  branch: string;
  seq: number;
  fs: FsModel;
}

/** Everything the engine holds that the model mirrors: branches, their lineage and snapshots. */
export class WorkspaceModel {
  readonly branches = new Map<string, FsModel>();
  /** child -> parent, for fork-depth and delete rules */
  readonly parents = new Map<string, string | null>();
  readonly snapshots = new Map<string, SnapshotModel>();

  readonly defaultBranch: string;

  constructor(defaultBranch: string) {
    this.defaultBranch = defaultBranch;
    this.branches.set(defaultBranch, new FsModel());
    this.parents.set(defaultBranch, null);
  }

  forkDepth(branch: string): number {
    let d = 0;
    let cur = this.parents.get(branch);
    while (cur) {
      d++;
      cur = this.parents.get(cur);
    }
    return d;
  }

  hasChildren(branch: string): boolean {
    for (const p of this.parents.values()) if (p === branch) return true;
    return false;
  }

  hasSnapshots(branch: string): boolean {
    for (const s of this.snapshots.values()) if (s.branch === branch) return true;
    return false;
  }
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function firstDiff(a: Uint8Array, b: Uint8Array): string {
  if (a.byteLength !== b.byteLength) return `length ${a.byteLength} != expected ${b.byteLength}`;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) {
      const zeros = a.subarray(i, Math.min(a.byteLength, i + 64)).every((x) => x === 0);
      return `byte ${i}: got 0x${a[i]!.toString(16)} expected 0x${b[i]!.toString(16)}${zeros ? " (run of zeros)" : ""}`;
    }
  }
  return "identical";
}

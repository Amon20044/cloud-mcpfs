import { DEFAULT_MEMORY_LAYOUT, type MemoryLayoutConfig } from "./config.ts";
import { joinPath, normalizePath, stripTrailingSlashes } from "./path.ts";
import { PosixError, type ActorContext, type MergeResult, type SnapshotInfo } from "./posix.ts";
import type { LayeredSearchResult } from "./search.ts";
import type { LinuxVfsEngine, XattrWrite } from "./vfs.ts";

/** Extended attribute on a memory that a newer one replaced: the newer memory's path. */
export const SUPERSEDED_BY_XATTR = "memory.superseded_by";
/** Extended attribute on a replacement memory: the path of the memory it replaced. */
export const SUPERSEDES_XATTR = "memory.supersedes";

/** How many `-N` suffixes remember tries before giving up on a slug. */
const MAX_SLOTS = 1000;
/** How many times remember retries one slot that other writers keep changing. */
const SLOT_RETRIES = 8;

/**
 * Agent Long-Term Memory built directly on Linux Filesystem semantics ("Everything is a File").
 *
 * Zero hardcoded paths — every tier directory & branch naming prefix comes from MemoryLayoutConfig:
 *  - episodic   : timestamped observations, tool outcomes, conversation turns
 *  - semantic   : distilled facts, user preferences, system architecture conclusions
 *  - procedural : reusable workflows, runbooks, debugging playbooks
 *  - working    : active session scratchpad isolated on an O(1) CoW branch
 */

export type MemoryTier = "episodic" | "semantic" | "procedural" | "working";

export interface RememberInput {
  tier: MemoryTier;
  key: string;
  content: string;
  tags?: string[];
  source?: string;
  confidence?: number;
  branch?: string;
  actor?: ActorContext;
}

export interface MemoryRecord {
  path: string;
  tier: MemoryTier;
  key: string;
  tags: string[];
  updatedAt: string;
  content: string;
}

function slugifyKey(raw: string): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/-+/g, "-");
  return trimSlugEdges(clean) || `note-${Date.now().toString(36)}`;
}

/** Drops leading and trailing `-` and `/` with a scan: `/[-/]+$/` is quadratic on long runs. */
function trimSlugEdges(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && (s[start] === "-" || s[start] === "/")) start++;
  while (end > start && (s[end - 1] === "-" || s[end - 1] === "/")) end--;
  return s.slice(start, end);
}

function renderMemoryMarkdown(input: RememberInput, isoNow: string): string {
  const fm = [
    "---",
    `tier: ${input.tier}`,
    `key: ${input.key}`,
    `updated_at: ${isoNow}`,
    input.source ? `source: ${input.source}` : null,
    input.confidence !== undefined ? `confidence: ${input.confidence}` : null,
    input.tags?.length ? `tags: [${input.tags.join(", ")}]` : null,
    "---",
    "",
  ]
    .filter((l) => l !== null)
    .join("\n");
  return `${fm}${input.content.trim()}\n`;
}

function isCode(e: unknown, code: string): boolean {
  return e instanceof PosixError && e.code === code;
}

/** The `key:` line of a note's front matter, as remember wrote it. */
function frontmatterKey(text: string): string | null {
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---", 4);
  const head = end === -1 ? "" : text.slice(4, end);
  for (const line of head.split("\n")) {
    if (line.startsWith("key: ")) return line.slice("key: ".length);
  }
  return null;
}

export class AgentMemory {
  private readonly vfs: LinuxVfsEngine;
  readonly layout: MemoryLayoutConfig;
  readonly defaultBranch: string;

  constructor(vfs: LinuxVfsEngine, opts?: { layout?: Partial<MemoryLayoutConfig>; defaultBranch?: string }) {
    this.vfs = vfs;
    const rootDir = stripTrailingSlashes(opts?.layout?.rootDir ?? vfs.config.memory.rootDir ?? DEFAULT_MEMORY_LAYOUT.rootDir);
    this.layout = {
      rootDir,
      episodicDir: opts?.layout?.episodicDir ?? vfs.config.memory.episodicDir ?? `${rootDir}/episodic`,
      semanticDir: opts?.layout?.semanticDir ?? vfs.config.memory.semanticDir ?? `${rootDir}/semantic`,
      proceduralDir: opts?.layout?.proceduralDir ?? vfs.config.memory.proceduralDir ?? `${rootDir}/procedural`,
      workingDir: opts?.layout?.workingDir ?? vfs.config.memory.workingDir ?? `${rootDir}/working`,
      sessionBranchPrefix:
        opts?.layout?.sessionBranchPrefix ?? vfs.config.memory.sessionBranchPrefix ?? DEFAULT_MEMORY_LAYOUT.sessionBranchPrefix,
    };
    this.defaultBranch = opts?.defaultBranch ?? vfs.config.defaultBranch;
  }

  tierDir(tier: MemoryTier): string {
    switch (tier) {
      case "episodic":
        return this.layout.episodicDir;
      case "semantic":
        return this.layout.semanticDir;
      case "procedural":
        return this.layout.proceduralDir;
      case "working":
        return this.layout.workingDir;
    }
  }

  pathFor(tier: MemoryTier, key: string, dateIso?: string): string {
    const slug = slugifyKey(key);
    const filename = slug.endsWith(".md") ? slug : `${slug}.md`;
    if (tier === "episodic") {
      const day = (dateIso ?? new Date().toISOString()).slice(0, 10);
      return joinPath(this.tierDir("episodic"), day, filename);
    }
    return joinPath(this.tierDir(tier), filename);
  }

  /**
   * Persist a structured Markdown memory note into the configured tier (atomic + indexed).
   *
   * A memory never silently replaces a different one:
   * - episodic notes are observations, so a second note with the same slug on the same day
   *   is stored beside the first as `slug-2.md`, `slug-3.md`, ...
   * - semantic, procedural and working notes are facts keyed by `key`: remembering the same
   *   key again updates that note, while a different key that happens to share its slug
   *   (`"Rate limits"` and `"rate-limits"`) gets its own `-N` file.
   */
  async remember(input: RememberInput): Promise<{ path: string; version: number; tier: MemoryTier }> {
    const created = await this.store(input, { updateSameKey: input.tier !== "episodic" });
    return { path: created.path, version: created.version, tier: input.tier };
  }

  /** Write a new note into the first free slot, or over the note that holds the same key. */
  private async store(
    input: RememberInput,
    opts: { updateSameKey: boolean; xattrs?: (path: string) => XattrWrite[] },
  ): Promise<{ path: string; version: number }> {
    const iso = new Date().toISOString();
    const base = this.pathFor(input.tier, input.key, iso);
    const stem = base.slice(0, -".md".length);
    const body = renderMemoryMarkdown(input, iso);
    const branch = input.branch ?? this.defaultBranch;
    const write = async (path: string, expectedVersion: number) =>
      this.vfs.writeFile(path, body, {
        branch,
        createParents: true,
        expectedVersion,
        actor: input.actor,
        xattrs: opts.xattrs?.(path),
      });

    for (let n = 1; n <= MAX_SLOTS; n++) {
      const path = n === 1 ? base : `${stem}-${n}.md`;
      slot: for (let attempt = 0; attempt < SLOT_RETRIES; attempt++) {
        try {
          const stat = await write(path, 0);
          return { path, version: stat.version };
        } catch (e) {
          if (!isCode(e, "EAGAIN")) throw e;
        }
        // The slot is taken. Only the note holding the same key may be replaced.
        if (!opts.updateSameKey) break slot;
        let current: { version: number; text: string };
        try {
          const st = this.vfs.stat(path, { branch, actor: input.actor });
          current = { version: st.version, text: await this.vfs.readText(path, { branch, actor: input.actor }) };
        } catch (e) {
          if (isCode(e, "ENOENT")) continue slot; // deleted in between: try to create it again
          throw e;
        }
        if (frontmatterKey(current.text) !== input.key) break slot;
        try {
          const stat = await write(path, current.version);
          return { path, version: stat.version };
        } catch (e) {
          if (!isCode(e, "EAGAIN")) throw e; // changed in between: look again
        }
      }
    }
    throw new PosixError("EEXIST", `no free memory path for key '${input.key}' after ${MAX_SLOTS} tries`, {
      path: base,
      syscall: "remember",
    });
  }

  /**
   * Layer-by-layer parallel memory recall across working / semantic / episodic / procedural tiers.
   *
   * Only the memory tree is searched, never the rest of the workspace. Memories that a newer
   * one superseded are left out unless `includeSuperseded` is set.
   */
  async recall(
    query: string,
    opts?: {
      tier?: MemoryTier;
      branch?: string;
      limit?: number;
      deepScan?: boolean;
      includeSuperseded?: boolean;
      actor?: ActorContext;
    },
  ): Promise<LayeredSearchResult> {
    const cwd = normalizePath(opts?.tier ? this.tierDir(opts.tier) : this.layout.rootDir);
    const branch = opts?.branch ?? this.defaultBranch;
    const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 8)));
    const result = await this.vfs.search(query, {
      branch,
      cwd,
      pathPrefix: cwd,
      glob: `${cwd}/**/*`,
      // Ask for more than the caller wants, so dropping superseded notes still leaves enough.
      limit: opts?.includeSuperseded ? limit : Math.min(100, limit * 2),
      deepScan: opts?.deepScan,
      actor: opts?.actor,
    });
    if (opts?.includeSuperseded) return result;
    const hits = result.hits.filter((h) => {
      try {
        return this.vfs.getXattr(h.path, SUPERSEDED_BY_XATTR, { branch, actor: opts?.actor }) === null;
      } catch {
        return false; // gone or unreadable since the search ran
      }
    });
    return { ...result, hits: hits.slice(0, limit), truncated: result.truncated || hits.length > limit };
  }

  /** Remove an outdated memory entry safely (reversible via trash by default). */
  forget(path: string, opts?: { branch?: string; permanent?: boolean; actor?: ActorContext }): void {
    const branch = opts?.branch ?? this.defaultBranch;
    if (opts?.permanent) {
      this.vfs.rm(path, { branch, force: true, actor: opts?.actor });
    } else {
      this.vfs.trash(path, { branch, actor: opts?.actor });
    }
  }

  /** List stored memory files in one tier or across all configured memory tiers. */
  list(opts?: { tier?: MemoryTier; branch?: string; actor?: ActorContext }): { path: string; size: number; mtimeMs: number; version: number }[] {
    const root = opts?.tier ? this.tierDir(opts.tier) : this.layout.rootDir;
    try {
      return this.vfs
        .find(root, { branch: opts?.branch ?? this.defaultBranch, type: "file", actor: opts?.actor })
        .map((e) => ({ path: e.path, size: e.size, mtimeMs: e.mtimeMs, version: e.version }));
    } catch {
      return [];
    }
  }

  /** Update an existing memory entry with optimistic concurrency verification. */
  async update(
    path: string,
    content: string,
    opts?: { branch?: string; expectedVersion?: number; idempotencyKey?: string; actor?: ActorContext },
  ): Promise<{ path: string; version: number }> {
    const stat = await this.vfs.writeFile(path, content, {
      branch: opts?.branch ?? this.defaultBranch,
      expectedVersion: opts?.expectedVersion,
      idempotencyKey: opts?.idempotencyKey,
      actor: opts?.actor,
    });
    return { path, version: stat.version };
  }

  /**
   * Supersede an outdated memory with a newer verified record, preserving provenance via xattrs.
   *
   * One transaction: the new note, its `memory.supersedes` link and the old note's
   * `memory.superseded_by` link all land together, or none do (for example when `oldPath`
   * does not exist). The new note always gets its own file, even when it reuses the old key.
   */
  async supersede(
    oldPath: string,
    replacement: RememberInput,
  ): Promise<{ oldPath: string; newPath: string; version: number; tier: MemoryTier }> {
    const branch = replacement.branch ?? this.defaultBranch;
    const old = normalizePath(oldPath);
    const created = await this.store(
      { ...replacement, branch },
      {
        updateSameKey: false,
        xattrs: (newPath) => [
          { name: SUPERSEDES_XATTR, value: old },
          { path: old, name: SUPERSEDED_BY_XATTR, value: newPath },
        ],
      },
    );
    return { oldPath: old, newPath: created.path, version: created.version, tier: replacement.tier };
  }

  /** Export all memory entries (with content & xattr provenance) for portable backups or migrations. */
  async exportAll(opts?: { tier?: MemoryTier; branch?: string; actor?: ActorContext }): Promise<
    { path: string; version: number; mtimeMs: number; content: string; attributes: Record<string, string> }[]
  > {
    const branch = opts?.branch ?? this.defaultBranch;
    const files = this.list({ tier: opts?.tier, branch, actor: opts?.actor });
    const out: { path: string; version: number; mtimeMs: number; content: string; attributes: Record<string, string> }[] = [];
    for (const f of files) {
      const content = await this.vfs.readText(f.path, { branch, actor: opts?.actor });
      const attributes = this.vfs.listXattr(f.path, { branch, actor: opts?.actor });
      out.push({ path: f.path, version: f.version, mtimeMs: f.mtimeMs, content, attributes });
    }
    return out;
  }

  /** Start an isolated agent reasoning session via O(1) CoW fork. */
  startSession(sessionId: string, opts?: { fromBranch?: string; actor?: ActorContext }): { branch: string } {
    const branch = `${this.layout.sessionBranchPrefix}${slugifyKey(sessionId)}`;
    this.vfs.fork(opts?.fromBranch ?? this.defaultBranch, branch, { actor: opts?.actor });
    return { branch };
  }

  /** Snapshot main before consolidating verified session learnings via 3-way merge. */
  async consolidateSession(
    sessionBranch: string,
    opts?: { targetBranch?: string; strategy?: "abort" | "ours" | "theirs"; actor?: ActorContext },
  ): Promise<{ checkpoint: SnapshotInfo; merge: MergeResult }> {
    const target = opts?.targetBranch ?? this.defaultBranch;
    const snapName = `pre-merge-${Date.now().toString(36)}`;
    const checkpoint = this.vfs.snapshot(snapName, {
      branch: target,
      message: `Auto checkpoint before merging ${sessionBranch}`,
      actor: opts?.actor,
    });
    const merge = await this.vfs.merge(sessionBranch, target, {
      strategy: opts?.strategy ?? "abort",
      actor: opts?.actor,
    });
    return { checkpoint, merge };
  }

  /** Create an O(1) memory checkpoint before risky agent operations. */
  checkpoint(name: string, opts?: { branch?: string; message?: string; actor?: ActorContext }): SnapshotInfo {
    return this.vfs.snapshot(name, {
      branch: opts?.branch ?? this.defaultBranch,
      message: opts?.message ?? "Agent memory checkpoint",
      actor: opts?.actor,
    });
  }

  /** Instant O(delta) rollback if an agent corrupts or hallucinates into memory. */
  rollback(name: string, opts?: { actor?: ActorContext }): SnapshotInfo {
    return this.vfs.restore(name, { actor: opts?.actor });
  }
}

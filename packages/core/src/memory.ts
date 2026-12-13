import { DEFAULT_MEMORY_LAYOUT, type MemoryLayoutConfig } from "./config.ts";
import { joinPath } from "./path.ts";
import type { ActorContext, MergeResult, SnapshotInfo } from "./posix.ts";
import type { LayeredSearchResult } from "./search.ts";
import type { LinuxVfsEngine } from "./vfs.ts";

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
    .replace(/-+/g, "-")
    .replace(/^[-/]+|[-/]+$/g, "");
  return clean || `note-${Date.now().toString(36)}`;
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

export class AgentMemory {
  private readonly vfs: LinuxVfsEngine;
  readonly layout: MemoryLayoutConfig;
  readonly defaultBranch: string;

  constructor(vfs: LinuxVfsEngine, opts?: { layout?: Partial<MemoryLayoutConfig>; defaultBranch?: string }) {
    this.vfs = vfs;
    const rootDir = (opts?.layout?.rootDir ?? vfs.config.memory.rootDir ?? DEFAULT_MEMORY_LAYOUT.rootDir).replace(/\/+$/, "");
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

  /** Persist a structured Markdown memory note into the configured tier (atomic + indexed). */
  async remember(input: RememberInput): Promise<{ path: string; version: number; tier: MemoryTier }> {
    const iso = new Date().toISOString();
    const path = this.pathFor(input.tier, input.key, iso);
    const body = renderMemoryMarkdown(input, iso);
    const stat = await this.vfs.writeFile(path, body, {
      branch: input.branch ?? this.defaultBranch,
      createParents: true,
      actor: input.actor,
    });
    return { path, version: stat.version, tier: input.tier };
  }

  /** Layer-by-layer parallel memory recall across working / semantic / episodic / procedural tiers. */
  async recall(
    query: string,
    opts?: { tier?: MemoryTier; branch?: string; limit?: number; deepScan?: boolean; actor?: ActorContext },
  ): Promise<LayeredSearchResult> {
    const cwd = opts?.tier ? this.tierDir(opts.tier) : this.layout.rootDir;
    return this.vfs.search(query, {
      branch: opts?.branch ?? this.defaultBranch,
      cwd,
      glob: `${cwd}/**/*`,
      limit: opts?.limit ?? 8,
      deepScan: opts?.deepScan,
      actor: opts?.actor,
    });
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

  /** Supersede an outdated memory with a newer verified record, preserving provenance via xattrs. */
  async supersede(
    oldPath: string,
    replacement: RememberInput,
  ): Promise<{ oldPath: string; newPath: string; version: number; tier: MemoryTier }> {
    const branch = replacement.branch ?? this.defaultBranch;
    const created = await this.remember({ ...replacement, branch });
    this.vfs.setXattr(oldPath, "memory.superseded_by", created.path, { branch, actor: replacement.actor });
    this.vfs.setXattr(created.path, "memory.supersedes", oldPath, { branch, actor: replacement.actor });
    return { oldPath, newPath: created.path, version: created.version, tier: created.tier };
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

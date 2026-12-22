import {
  stripTrailingSlashes,
  McpInvalidParamsError,
  POSIX_ERRNO,
  PosixError,
  base64ToBytes,
  bytesToBase64,
  unwrapToolResult,
  type AuditEvent,
  type BranchInfo,
  type CatResult,
  type ChecksumResult,
  type DiffEntry,
  type Dirent,
  type DuEntry,
  type FileDiffResult,
  type FileVersionInfo,
  type GcReport,
  type GrepMatch,
  type LayeredSearchResult,
  type LockInfo,
  type MergeResult,
  type OccurrenceSearchResult,
  type PatchPreviewResult,
  type PosixCode,
  type SearchMode,
  type SnapshotInfo,
  type Stat,
  type StatFs,
  type TrashEntry,
  type WcResult,
} from "@cloud-mcpfs/core";

export interface McpfsClientOptions {
  baseUrl: string;
  workspace?: string;
  branch?: string;
  apiKey?: string;
  agent?: string;
  tenant?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Zero-dependency Cloud MCPFS client (works in Node 22+, Bun, Deno, Cloudflare Workers, and browsers).
 */
export class McpfsClient {
  readonly baseUrl: string;
  readonly workspace: string;
  readonly defaultBranch: string;
  private readonly apiKey?: string;
  private readonly agent: string;
  private readonly tenant?: string;
  private readonly fetchFn: typeof fetch;

  constructor(opts: McpfsClientOptions) {
    this.baseUrl = stripTrailingSlashes(opts.baseUrl);
    this.workspace = opts.workspace ?? "default";
    this.defaultBranch = opts.branch ?? "main";
    this.apiKey = opts.apiKey;
    this.agent = opts.agent ?? "mcpfs-sdk";
    this.tenant = opts.tenant;
    this.fetchFn = opts.fetchImpl ?? fetch;
  }

  /** Return a scoped client pinned to a different branch (e.g. after `fork`). */
  onBranch(branch: string): McpfsClient {
    return new McpfsClient({
      baseUrl: this.baseUrl,
      workspace: this.workspace,
      branch,
      apiKey: this.apiKey,
      agent: this.agent,
      tenant: this.tenant,
      fetchImpl: this.fetchFn,
    });
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { "x-mcpfs-agent": this.agent, ...extra };
    if (this.apiKey) h.authorization = `Bearer ${this.apiKey}`;
    if (this.tenant) h["x-mcpfs-tenant"] = this.tenant;
    return h;
  }

  /** `opts.branch`, or this client's branch. */
  private b(opts?: { branch?: string }): string {
    return opts?.branch ?? this.defaultBranch;
  }

  /* ==================== POSIX File & Metadata API ==================== */

  async readFile(path: string, opts?: { branch?: string; offset?: number; length?: number }): Promise<Uint8Array> {
    const res = await this.mcpCall<{ data: string }>("fs_read", {
      path,
      branch: this.b(opts),
      offset: opts?.offset,
      length: opts?.length,
      encoding: "base64",
    });
    return base64ToBytes(res.data);
  }

  async readText(path: string, opts?: { branch?: string; offset?: number; length?: number }): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path, opts));
  }

  writeFile(
    path: string,
    content: Uint8Array | string,
    opts?: { branch?: string; createParents?: boolean; expectedVersion?: number; idempotencyKey?: string; mode?: number; offset?: number },
  ): Promise<Stat> {
    return this.mcpCall("fs_write", {
      path,
      ...encodeContent(content),
      branch: this.b(opts),
      createParents: opts?.createParents ?? true,
      expectedVersion: opts?.expectedVersion,
      idempotencyKey: opts?.idempotencyKey,
      mode: opts?.mode,
      offset: opts?.offset,
    });
  }

  appendFile(path: string, content: Uint8Array | string, opts?: { branch?: string }): Promise<Stat> {
    return this.mcpCall("fs_append", { path, ...encodeContent(content), branch: this.b(opts) });
  }

  editFile(
    path: string,
    oldString: string,
    newString: string,
    opts?: { branch?: string; replaceAll?: boolean; expectedVersion?: number; idempotencyKey?: string },
  ): Promise<{ stat: Stat; replacements: number }> {
    return this.mcpCall("fs_edit", {
      path,
      oldString,
      newString,
      branch: this.b(opts),
      replaceAll: opts?.replaceAll,
      expectedVersion: opts?.expectedVersion,
      idempotencyKey: opts?.idempotencyKey,
    });
  }

  truncate(path: string, length = 0, opts?: { branch?: string }): Promise<Stat> {
    return this.mcpCall("fs_truncate", { path, length, branch: this.b(opts) });
  }

  touch(path: string, opts?: { branch?: string }): Promise<Stat> {
    return this.mcpCall("fs_touch", { path, branch: this.b(opts) });
  }

  cat(
    path: string,
    opts?: { branch?: string; startLine?: number; endLine?: number; numberLines?: boolean },
  ): Promise<CatResult> {
    return this.mcpCall("fs_cat", {
      path,
      branch: this.b(opts),
      startLine: opts?.startLine,
      endLine: opts?.endLine,
      numberLines: opts?.numberLines,
    });
  }

  head(path: string, lines = 20, opts?: { branch?: string; numberLines?: boolean }): Promise<CatResult> {
    return this.mcpCall("fs_head", { path, lines, branch: this.b(opts), numberLines: opts?.numberLines });
  }

  tail(path: string, lines = 20, opts?: { branch?: string; numberLines?: boolean }): Promise<CatResult> {
    return this.mcpCall("fs_tail", { path, lines, branch: this.b(opts), numberLines: opts?.numberLines });
  }

  wc(path: string, opts?: { branch?: string }): Promise<WcResult> {
    return this.mcpCall("fs_wc", { path, branch: this.b(opts) });
  }

  editLines(
    path: string,
    opts: { startLine: number; endLine: number; replacement: string; expectedVersion?: number; branch?: string },
  ): Promise<{ stat: Stat; oldLineCount: number; newLineCount: number }> {
    return this.mcpCall("fs_edit_lines", { path, ...opts, branch: this.b(opts) });
  }

  insertLines(
    path: string,
    opts: { afterLine: number; content: string; expectedVersion?: number; branch?: string },
  ): Promise<{ stat: Stat; insertedLines: number }> {
    return this.mcpCall("fs_insert_lines", { path, ...opts, branch: this.b(opts) });
  }

  deleteLines(
    path: string,
    opts: { startLine: number; endLine: number; expectedVersion?: number; branch?: string },
  ): Promise<{ stat: Stat; deletedLines: number }> {
    return this.mcpCall("fs_delete_lines", { path, ...opts, branch: this.b(opts) });
  }

  copyLines(
    srcPath: string,
    dstPath: string,
    opts: {
      startLine: number;
      endLine: number;
      insertMode?: "overwrite" | "append" | "insert";
      insertAfterLine?: number;
      sourceBranch?: string;
      targetBranch?: string;
    },
  ): Promise<{ stat: Stat; copiedLines: number; content: string }> {
    return this.mcpCall("fs_copy_lines", {
      srcPath,
      dstPath,
      ...opts,
      sourceBranch: opts.sourceBranch ?? this.defaultBranch,
      targetBranch: opts.targetBranch ?? this.defaultBranch,
    });
  }

  searchOccurrences(
    pattern: string,
    opts?: {
      path?: string;
      glob?: string;
      regex?: boolean;
      ignoreCase?: boolean;
      contextLines?: number;
      maxMatches?: number;
      branch?: string;
    },
  ): Promise<OccurrenceSearchResult> {
    return this.mcpCall("fs_search_occurrences", { pattern, ...opts, branch: this.b(opts) });
  }

  replaceInFiles(
    pattern: string,
    replacement: string,
    opts?: {
      rootPath?: string;
      glob?: string;
      regex?: boolean;
      ignoreCase?: boolean;
      dryRun?: boolean;
      branch?: string;
    },
  ): Promise<{ filesChanged: number; totalReplacements: number; files: { path: string; replacements: number }[] }> {
    return this.mcpCall("fs_replace_in_files", { pattern, replacement, ...opts, branch: this.b(opts) });
  }

  diffFiles(
    pathA: string,
    pathB: string,
    opts?: { branchA?: string; branchB?: string },
  ): Promise<FileDiffResult> {
    return this.mcpCall("fs_diff_files", {
      pathA,
      pathB,
      branchA: opts?.branchA ?? this.defaultBranch,
      branchB: opts?.branchB ?? this.defaultBranch,
    });
  }

  du(path = "/", opts?: { maxDepth?: number; branch?: string }): Promise<DuEntry[]> {
    return this.mcpCall("fs_du", { path, maxDepth: opts?.maxDepth, branch: this.b(opts) });
  }

  batchRead(
    paths: string[],
    opts?: { branch?: string; concurrency?: number },
  ): Promise<{ path: string; ok: boolean; content?: string; size?: number; error?: string }[]> {
    return this.mcpCall("fs_batch_read", { paths, branch: this.b(opts), concurrency: opts?.concurrency });
  }

  batchWrite(
    files: { path: string; content: string; mode?: number }[],
    opts?: { branch?: string; concurrency?: number },
  ): Promise<{ path: string; ok: boolean; stat?: Stat; error?: string }[]> {
    return this.mcpCall("fs_batch_write", { files, branch: this.b(opts), concurrency: opts?.concurrency });
  }

  search(
    query: string,
    opts?: {
      cwd?: string;
      pathPrefix?: string;
      mode?: SearchMode;
      glob?: string;
      extensions?: string[];
      exclude?: string[];
      minSize?: number;
      maxSize?: number;
      limit?: number;
      deepScan?: boolean;
      deadlineMs?: number;
      maxScanBytes?: number;
      maxStorageRequests?: number;
      branch?: string;
    },
  ): Promise<LayeredSearchResult> {
    return this.mcpCall("fs_search", { query, ...opts, cwd: opts?.cwd ?? "/", branch: this.b(opts) });
  }

  prepend(
    path: string,
    content: string,
    opts?: { expectedVersion?: number; idempotencyKey?: string; branch?: string },
  ): Promise<Stat> {
    return this.mcpCall("fs_prepend", { path, content, ...opts, branch: this.b(opts) });
  }

  moveLines(
    srcPath: string,
    dstPath: string,
    opts: {
      startLine: number;
      endLine: number;
      insertMode?: "overwrite" | "append" | "insert";
      insertAfterLine?: number;
      idempotencyKey?: string;
      branch?: string;
    },
  ): Promise<{ srcStat: Stat; dstStat: Stat; movedLines: number; content: string }> {
    return this.mcpCall("fs_move_lines", { srcPath, dstPath, ...opts, branch: this.b(opts) });
  }

  previewPatch(path: string, patch: string, opts?: { branch?: string }): Promise<PatchPreviewResult> {
    return this.mcpCall("fs_preview_patch", { path, patch, branch: this.b(opts) });
  }

  applyPatch(
    path: string,
    patch: string,
    opts?: { expectedVersion?: number; idempotencyKey?: string; branch?: string },
  ): Promise<{ stat: Stat; hunksApplied: number; added: number; removed: number }> {
    return this.mcpCall("fs_apply_patch", { path, patch, ...opts, branch: this.b(opts) });
  }

  checksum(path: string, opts?: { branch?: string }): Promise<ChecksumResult> {
    return this.mcpCall("fs_checksum", { path, branch: this.b(opts) });
  }

  verifyChecksum(
    path: string,
    expectedSha256: string,
    opts?: { branch?: string },
  ): Promise<{ valid: boolean; path: string; expected: string; actual: string; version: number }> {
    return this.mcpCall("fs_checksum", { path, expectedSha256, branch: this.b(opts) });
  }

  listVersions(path: string, opts?: { limit?: number; branch?: string }): Promise<FileVersionInfo[]> {
    return this.mcpCall("fs_list_versions", { path, limit: opts?.limit, branch: this.b(opts) });
  }

  restoreVersion(
    path: string,
    version: number,
    opts?: { expectedVersion?: number; branch?: string },
  ): Promise<{ stat: Stat; restoredFromVersion: number }> {
    return this.mcpCall("fs_restore_version", { path, version, expectedVersion: opts?.expectedVersion, branch: this.b(opts) });
  }

  trash(path: string, opts?: { branch?: string }): Promise<TrashEntry> {
    return this.mcpCall("fs_trash", { path, branch: this.b(opts) });
  }

  listTrash(opts?: { limit?: number; branch?: string }): Promise<TrashEntry[]> {
    return this.mcpCall("fs_list_trash", { limit: opts?.limit, branch: this.b(opts) });
  }

  restoreTrash(trashId: string, opts?: { restorePath?: string }): Promise<{ restoredPath: string; branch: string; stat: Stat }> {
    return this.mcpCall("fs_restore_trash", { trashId, restorePath: opts?.restorePath });
  }

  setXattr(path: string, name: string, value: string, opts?: { branch?: string }): Promise<{ path: string; name: string; value: string }> {
    return this.mcpCall("fs_setfattr", { path, name, value, branch: this.b(opts) });
  }

  async getXattr(path: string, name: string, opts?: { branch?: string }): Promise<string | null> {
    return (await this.mcpCall<{ value: string | null }>("fs_getfattr", { path, name, branch: this.b(opts) })).value;
  }

  async listXattr(path: string, opts?: { branch?: string }): Promise<Record<string, string>> {
    return (await this.mcpCall<{ attributes: Record<string, string> }>("fs_getfattr", { path, branch: this.b(opts) })).attributes;
  }

  async removeXattr(path: string, name: string, opts?: { branch?: string }): Promise<void> {
    await this.mcpCall("fs_setfattr", { path, name, remove: true, branch: this.b(opts) });
  }

  stat(path: string, opts?: { branch?: string }): Promise<Stat> {
    return this.mcpCall("fs_stat", { path, branch: this.b(opts), followSymlinks: true });
  }

  lstat(path: string, opts?: { branch?: string }): Promise<Stat> {
    return this.mcpCall("fs_stat", { path, branch: this.b(opts), followSymlinks: false });
  }

  async readlink(path: string, opts?: { branch?: string }): Promise<string> {
    return (await this.mcpCall<{ target: string }>("fs_readlink", { path, branch: this.b(opts) })).target;
  }

  readdir(path = "/", opts?: { branch?: string }): Promise<Dirent[]> {
    return this.mcpCall("fs_ls", { path, branch: this.b(opts) });
  }

  mkdir(path: string, opts?: { branch?: string; recursive?: boolean; mode?: number }): Promise<Stat> {
    return this.mcpCall("fs_mkdir", { path, branch: this.b(opts), recursive: opts?.recursive ?? true, mode: opts?.mode });
  }

  async rmdir(path: string, opts?: { branch?: string }): Promise<void> {
    await this.mcpCall("fs_rmdir", { path, branch: this.b(opts) });
  }

  async rm(path: string, opts?: { branch?: string; recursive?: boolean; force?: boolean }): Promise<void> {
    await this.mcpCall("fs_rm", { path, branch: this.b(opts), recursive: opts?.recursive, force: opts?.force });
  }

  async rename(from: string, to: string, opts?: { branch?: string }): Promise<void> {
    await this.mcpCall("fs_mv", { from, to, branch: this.b(opts) });
  }

  copyFile(from: string, to: string, opts?: { branch?: string; createParents?: boolean }): Promise<Stat> {
    return this.mcpCall("fs_cp", { from, to, branch: this.b(opts), createParents: opts?.createParents ?? true });
  }

  symlink(target: string, path: string, opts?: { branch?: string }): Promise<Stat> {
    return this.mcpCall("fs_ln", { target, path, symbolic: true, branch: this.b(opts) });
  }

  link(target: string, path: string, opts?: { branch?: string }): Promise<Stat> {
    return this.mcpCall("fs_ln", { target, path, symbolic: false, branch: this.b(opts) });
  }

  chmod(path: string, mode: number, opts?: { branch?: string }): Promise<Stat> {
    return this.mcpCall("fs_chmod", { path, mode, branch: this.b(opts) });
  }

  chown(path: string, uid: number, gid: number, opts?: { branch?: string }): Promise<Stat> {
    return this.mcpCall("fs_chown", { path, uid, gid, branch: this.b(opts) });
  }

  /* ==================== Search, Branching, Snapshots, Locks, GC ==================== */

  find(
    rootPath = "/",
    opts?: { branch?: string; pattern?: string; type?: "file" | "dir" | "symlink"; maxDepth?: number },
  ): Promise<Dirent[]> {
    return this.mcpCall("fs_find", { rootPath, branch: this.b(opts), pattern: opts?.pattern, type: opts?.type, maxDepth: opts?.maxDepth });
  }

  grep(
    pattern: string,
    opts?: { branch?: string; rootPath?: string; glob?: string; ignoreCase?: boolean; maxMatches?: number },
  ): Promise<GrepMatch[]> {
    return this.mcpCall("fs_grep", {
      pattern,
      rootPath: opts?.rootPath ?? "/",
      branch: this.b(opts),
      glob: opts?.glob,
      ignoreCase: opts?.ignoreCase,
      maxMatches: opts?.maxMatches,
    });
  }

  tree(rootPath = "/", opts?: { branch?: string; maxDepth?: number }): Promise<string> {
    return this.mcpCall("fs_tree", { path: rootPath, branch: this.b(opts), maxDepth: opts?.maxDepth });
  }

  listBranches(): Promise<BranchInfo[]> {
    return this.mcpCall("fs_branches");
  }

  fork(newBranch: string, sourceBranch = this.defaultBranch): Promise<BranchInfo> {
    return this.mcpCall("fs_fork", { sourceBranch, newBranch });
  }

  async deleteBranch(name: string): Promise<void> {
    await this.mcpCall("fs_delete_branch", { name });
  }

  listSnapshots(): Promise<SnapshotInfo[]> {
    return this.mcpCall("fs_snapshots");
  }

  snapshot(name: string, opts?: { branch?: string; message?: string }): Promise<SnapshotInfo> {
    return this.mcpCall("fs_snapshot", { name, branch: this.b(opts), message: opts?.message ?? "" });
  }

  restore(name: string): Promise<SnapshotInfo> {
    return this.mcpCall("fs_restore", { name });
  }

  diff(from: string, to: string): Promise<DiffEntry[]> {
    return this.mcpCall("fs_diff", { from, to });
  }

  merge(
    sourceBranch: string,
    targetBranch = this.defaultBranch,
    strategy: "abort" | "ours" | "theirs" = "abort",
  ): Promise<MergeResult> {
    return this.mcpCall("fs_merge", { sourceBranch, targetBranch, strategy });
  }

  flock(path: string, mode: "shared" | "exclusive", opts?: { ttlMs?: number; branch?: string }): Promise<LockInfo> {
    return this.mcpCall("fs_lock", { path, mode, ttlMs: opts?.ttlMs, branch: this.b(opts) });
  }

  async funlock(path: string, opts?: { branch?: string }): Promise<void> {
    await this.mcpCall("fs_lock", { path, mode: "unlock", branch: this.b(opts) });
  }

  statfs(branch = this.defaultBranch): Promise<StatFs> {
    return this.mcpCall("fs_statfs", { branch });
  }

  audit(opts?: { limit?: number; agent?: string; branch?: string }): Promise<AuditEvent[]> {
    return this.mcpCall("fs_audit", { ...opts });
  }

  gc(gracePeriodMs?: number): Promise<GcReport> {
    return this.mcpCall("fs_gc", { gracePeriodMs });
  }

  /**
   * Calls one MCP tool over Streamable HTTP (`POST /mcp?workspace=...`). Every method above
   * goes through here, so the SDK, the CLI and any MCP host use the one server API.
   * Tool errors come back as the same `PosixError` or `McpInvalidParamsError` a local call throws.
   */
  async mcpCall<T = unknown>(toolName: string, args: Record<string, unknown> = {}): Promise<T> {
    const u = new URL(`${this.baseUrl}/mcp`);
    u.searchParams.set("workspace", this.workspace);
    const res = await this.fetchFn(u.toString(), {
      method: "POST",
      headers: this.headers({ "content-type": "application/json", accept: "application/json" }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++this.nextId,
        method: "tools/call",
        params: { name: toolName, arguments: dropUndefined(args) },
      }),
    });
    const text = await res.text();
    let json: {
      result?: { structuredContent?: unknown; content?: { text: string }[]; isError?: boolean; _meta?: Record<string, unknown> };
      error?: { code: number; message: string; data?: unknown } | string;
    };
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`MCPFS HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    if (typeof json.error === "object" && json.error !== null) throw mcpErrorFrom(json.error.message, json.error.data);
    if (!res.ok || json.result === undefined) {
      const detail = typeof json.error === "string" ? json.error : text.slice(0, 200) || res.statusText;
      throw new Error(`MCPFS HTTP ${res.status}: ${detail}`);
    }
    if (json.result.isError) throw mcpErrorFrom(json.result.content?.[0]?.text ?? "tool call failed", json.result.structuredContent);
    // Lists and plain values arrive wrapped in an object; hand back what the tool returned,
    // so a remote call gives the same shape as a local createToolExecutor call.
    return unwrapToolResult(json.result) as T;
  }

  private nextId = 0;
}

/** Tool arguments as JSON: keys whose value is undefined are left out. */
function dropUndefined(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) if (v !== undefined) out[k] = v;
  return out;
}

/** Text goes as UTF-8; bytes go as base64 so binary files round-trip exactly. */
function encodeContent(content: Uint8Array | string): { content: string; encoding?: "base64" } {
  return typeof content === "string" ? { content } : { content: bytesToBase64(content), encoding: "base64" };
}

/**
 * Rebuild the error a server-side tool threw from an MCP error or `isError` result, so remote
 * callers can branch on `err.code === "ENOENT"` or `err.issues` exactly as local callers do.
 */
function mcpErrorFrom(message: string, data: unknown): Error {
  const d = (typeof data === "object" && data !== null ? data : {}) as {
    code?: unknown;
    path?: unknown;
    syscall?: unknown;
    issues?: unknown;
  };
  if (typeof d.code === "string" && d.code in POSIX_ERRNO) {
    const code = d.code as PosixCode;
    const path = typeof d.path === "string" ? d.path : undefined;
    // PosixError puts "CODE: " in front and " 'path'" after; take them off so they are not doubled.
    let text = message.startsWith(`${code}: `) ? message.slice(code.length + 2) : message;
    if (path && text.endsWith(` '${path}'`)) text = text.slice(0, -(path.length + 3));
    return new PosixError(code, text, { path, syscall: typeof d.syscall === "string" ? d.syscall : undefined });
  }
  if (Array.isArray(d.issues)) return new McpInvalidParamsError(message, d.issues as McpInvalidParamsError["issues"]);
  return new Error(message);
}

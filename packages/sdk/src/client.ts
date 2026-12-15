import {
  McpInvalidParamsError,
  POSIX_ERRNO,
  PosixError,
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
} from "@mcpfs/core";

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
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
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

  private wsUrl(sub: string, params?: Record<string, string | number | boolean | undefined>): string {
    const u = new URL(`${this.baseUrl}/v1/ws/${encodeURIComponent(this.workspace)}${sub}`);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) u.searchParams.set(k, String(v));
      }
    }
    return u.toString();
  }

  private async requestJson<T>(
    method: string,
    sub: string,
    opts?: { params?: Record<string, string | number | boolean | undefined>; body?: unknown },
  ): Promise<T> {
    const res = await this.fetchFn(this.wsUrl(sub, opts?.params), {
      method,
      headers: this.headers(opts?.body !== undefined ? { "content-type": "application/json" } : undefined),
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      if (typeof json.code === "string") {
        throw new PosixError(json.code as PosixCode, String(json.error ?? res.statusText), {
          path: typeof json.path === "string" ? json.path : undefined,
        });
      }
      throw new Error(`MCPFS HTTP ${res.status}: ${String(json.error ?? text)}`);
    }
    return json as T;
  }

  /* ==================== POSIX File & Metadata API ==================== */

  async readFile(path: string, opts?: { branch?: string; offset?: number; length?: number }): Promise<Uint8Array> {
    const res = await this.fetchFn(
      this.wsUrl("/fs/file", {
        path,
        branch: opts?.branch ?? this.defaultBranch,
        offset: opts?.offset,
        length: opts?.length,
      }),
      { method: "GET", headers: this.headers() },
    );
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { code?: string; error?: string };
      if (err.code) throw new PosixError(err.code as PosixCode, err.error ?? res.statusText, { path });
      throw new Error(`MCPFS readFile failed: HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async readText(path: string, opts?: { branch?: string; offset?: number; length?: number }): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path, opts));
  }

  async writeFile(
    path: string,
    content: Uint8Array | string,
    opts?: { branch?: string; createParents?: boolean; expectedVersion?: number; idempotencyKey?: string; mode?: number; offset?: number },
  ): Promise<Stat> {
    const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const body = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? (data.buffer as ArrayBuffer)
      : data.slice().buffer;
    const res = await this.fetchFn(
      this.wsUrl("/fs/file", {
        path,
        branch: opts?.branch ?? this.defaultBranch,
        createParents: opts?.createParents ?? true,
        expectedVersion: opts?.expectedVersion,
        idempotencyKey: opts?.idempotencyKey,
        mode: opts?.mode,
        offset: opts?.offset,
      }),
      { method: "PUT", headers: this.headers({ "content-type": "application/octet-stream" }), body },
    );
    const json = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      if (typeof json.code === "string") throw new PosixError(json.code as PosixCode, String(json.error), { path });
      throw new Error(`MCPFS writeFile failed: HTTP ${res.status}`);
    }
    return json as unknown as Stat;
  }

  async appendFile(path: string, content: Uint8Array | string, opts?: { branch?: string }): Promise<Stat> {
    const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const body = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? (data.buffer as ArrayBuffer)
      : data.slice().buffer;
    const res = await this.fetchFn(
      this.wsUrl("/fs/file", { path, branch: opts?.branch ?? this.defaultBranch }),
      { method: "POST", headers: this.headers({ "content-type": "application/octet-stream" }), body },
    );
    return (await res.json()) as Stat;
  }

  editFile(
    path: string,
    oldString: string,
    newString: string,
    opts?: { branch?: string; replaceAll?: boolean; expectedVersion?: number },
  ): Promise<{ stat: Stat; replacements: number }> {
    return this.requestJson("POST", "/fs/edit", {
      body: { path, oldString, newString, branch: opts?.branch ?? this.defaultBranch, replaceAll: opts?.replaceAll, expectedVersion: opts?.expectedVersion },
    });
  }

  truncate(path: string, length = 0, opts?: { branch?: string }): Promise<Stat> {
    return this.requestJson("POST", "/fs/truncate", {
      body: { path, length, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  touch(path: string, opts?: { branch?: string }): Promise<Stat> {
    return this.requestJson("POST", "/fs/touch", {
      body: { path, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  cat(
    path: string,
    opts?: { branch?: string; startLine?: number; endLine?: number; numberLines?: boolean },
  ): Promise<CatResult> {
    return this.requestJson("GET", "/fs/cat", {
      params: {
        path,
        branch: opts?.branch ?? this.defaultBranch,
        startLine: opts?.startLine,
        endLine: opts?.endLine,
        numberLines: opts?.numberLines,
      },
    });
  }

  head(path: string, lines = 20, opts?: { branch?: string; numberLines?: boolean }): Promise<CatResult> {
    return this.requestJson("GET", "/fs/head", {
      params: { path, lines, branch: opts?.branch ?? this.defaultBranch, numberLines: opts?.numberLines },
    });
  }

  tail(path: string, lines = 20, opts?: { branch?: string; numberLines?: boolean }): Promise<CatResult> {
    return this.requestJson("GET", "/fs/tail", {
      params: { path, lines, branch: opts?.branch ?? this.defaultBranch, numberLines: opts?.numberLines },
    });
  }

  wc(path: string, opts?: { branch?: string }): Promise<WcResult> {
    return this.requestJson("GET", "/fs/wc", {
      params: { path, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  editLines(
    path: string,
    opts: { startLine: number; endLine: number; replacement: string; expectedVersion?: number; branch?: string },
  ): Promise<{ stat: Stat; oldLineCount: number; newLineCount: number }> {
    return this.requestJson("POST", "/fs/edit-lines", {
      body: { path, ...opts, branch: opts.branch ?? this.defaultBranch },
    });
  }

  insertLines(
    path: string,
    opts: { afterLine: number; content: string; expectedVersion?: number; branch?: string },
  ): Promise<{ stat: Stat; insertedLines: number }> {
    return this.requestJson("POST", "/fs/insert-lines", {
      body: { path, ...opts, branch: opts.branch ?? this.defaultBranch },
    });
  }

  deleteLines(
    path: string,
    opts: { startLine: number; endLine: number; expectedVersion?: number; branch?: string },
  ): Promise<{ stat: Stat; deletedLines: number }> {
    return this.requestJson("POST", "/fs/delete-lines", {
      body: { path, ...opts, branch: opts.branch ?? this.defaultBranch },
    });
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
    return this.requestJson("POST", "/fs/copy-lines", {
      body: {
        srcPath,
        dstPath,
        ...opts,
        sourceBranch: opts.sourceBranch ?? this.defaultBranch,
        targetBranch: opts.targetBranch ?? this.defaultBranch,
      },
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
    return this.requestJson("GET", "/fs/occurrences", {
      params: {
        pattern,
        path: opts?.path,
        glob: opts?.glob,
        regex: opts?.regex,
        ignoreCase: opts?.ignoreCase,
        contextLines: opts?.contextLines,
        maxMatches: opts?.maxMatches,
        branch: opts?.branch ?? this.defaultBranch,
      },
    });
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
    return this.requestJson("POST", "/fs/replace-in-files", {
      body: { pattern, replacement, ...opts, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  diffFiles(
    pathA: string,
    pathB: string,
    opts?: { branchA?: string; branchB?: string },
  ): Promise<FileDiffResult> {
    return this.requestJson("GET", "/fs/diff-files", {
      params: {
        pathA,
        pathB,
        branchA: opts?.branchA ?? this.defaultBranch,
        branchB: opts?.branchB ?? this.defaultBranch,
      },
    });
  }

  async du(path = "/", opts?: { maxDepth?: number; branch?: string }): Promise<DuEntry[]> {
    const res = await this.requestJson<{ entries: DuEntry[] }>("GET", "/fs/du", {
      params: { path, maxDepth: opts?.maxDepth, branch: opts?.branch ?? this.defaultBranch },
    });
    return res.entries;
  }

  async batchRead(
    paths: string[],
    opts?: { branch?: string; concurrency?: number },
  ): Promise<{ path: string; ok: boolean; content?: string; size?: number; error?: string }[]> {
    const res = await this.requestJson<{
      results: { path: string; ok: boolean; content?: string; size?: number; error?: string }[];
    }>("POST", "/fs/batch-read", {
      body: { paths, branch: opts?.branch ?? this.defaultBranch, concurrency: opts?.concurrency },
    });
    return res.results;
  }

  async batchWrite(
    files: { path: string; content: string; mode?: number }[],
    opts?: { branch?: string; concurrency?: number },
  ): Promise<{ path: string; ok: boolean; stat?: Stat; error?: string }[]> {
    const res = await this.requestJson<{
      results: { path: string; ok: boolean; stat?: Stat; error?: string }[];
    }>("POST", "/fs/batch-write", {
      body: { files, branch: opts?.branch ?? this.defaultBranch, concurrency: opts?.concurrency },
    });
    return res.results;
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
    return this.requestJson("GET", "/fs/search", {
      params: {
        q: query,
        cwd: opts?.cwd ?? "/",
        pathPrefix: opts?.pathPrefix,
        mode: opts?.mode,
        glob: opts?.glob,
        extensions: opts?.extensions?.join(","),
        exclude: opts?.exclude?.join(","),
        minSize: opts?.minSize,
        maxSize: opts?.maxSize,
        limit: opts?.limit,
        deepScan: opts?.deepScan,
        deadlineMs: opts?.deadlineMs,
        maxScanBytes: opts?.maxScanBytes,
        maxStorageRequests: opts?.maxStorageRequests,
        branch: opts?.branch ?? this.defaultBranch,
      },
    });
  }

  prepend(
    path: string,
    content: string,
    opts?: { expectedVersion?: number; idempotencyKey?: string; branch?: string },
  ): Promise<Stat> {
    return this.requestJson("POST", "/fs/prepend", {
      body: { path, content, ...opts, branch: opts?.branch ?? this.defaultBranch },
    });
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
    return this.requestJson("POST", "/fs/move-lines", {
      body: { srcPath, dstPath, ...opts, branch: opts.branch ?? this.defaultBranch },
    });
  }

  previewPatch(path: string, patch: string, opts?: { branch?: string }): Promise<PatchPreviewResult> {
    return this.requestJson("POST", "/fs/preview-patch", {
      body: { path, patch, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  applyPatch(
    path: string,
    patch: string,
    opts?: { expectedVersion?: number; idempotencyKey?: string; branch?: string },
  ): Promise<{ stat: Stat; hunksApplied: number; added: number; removed: number }> {
    return this.requestJson("POST", "/fs/apply-patch", {
      body: { path, patch, ...opts, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  checksum(path: string, opts?: { branch?: string }): Promise<ChecksumResult> {
    return this.requestJson("GET", "/fs/checksum", {
      params: { path, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  verifyChecksum(
    path: string,
    expectedSha256: string,
    opts?: { branch?: string },
  ): Promise<{ valid: boolean; path: string; expected: string; actual: string; version: number }> {
    return this.requestJson("GET", "/fs/checksum", {
      params: { path, expected: expectedSha256, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  async listVersions(path: string, opts?: { limit?: number; branch?: string }): Promise<FileVersionInfo[]> {
    const res = await this.requestJson<{ versions: FileVersionInfo[] }>("GET", "/fs/versions", {
      params: { path, limit: opts?.limit, branch: opts?.branch ?? this.defaultBranch },
    });
    return res.versions;
  }

  restoreVersion(
    path: string,
    version: number,
    opts?: { expectedVersion?: number; branch?: string },
  ): Promise<{ stat: Stat; restoredFromVersion: number }> {
    return this.requestJson("POST", "/fs/versions/restore", {
      body: { path, version, expectedVersion: opts?.expectedVersion, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  trash(path: string, opts?: { branch?: string }): Promise<TrashEntry> {
    return this.requestJson("POST", "/fs/trash", {
      body: { path, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  async listTrash(opts?: { limit?: number; branch?: string }): Promise<TrashEntry[]> {
    const res = await this.requestJson<{ entries: TrashEntry[] }>("GET", "/fs/trash", {
      params: { limit: opts?.limit, branch: opts?.branch ?? this.defaultBranch },
    });
    return res.entries;
  }

  restoreTrash(trashId: string, opts?: { restorePath?: string }): Promise<{ restoredPath: string; branch: string; stat: Stat }> {
    return this.requestJson("POST", "/fs/trash/restore", {
      body: { trashId, restorePath: opts?.restorePath },
    });
  }

  setXattr(path: string, name: string, value: string, opts?: { branch?: string }): Promise<{ path: string; name: string; value: string }> {
    return this.requestJson("POST", "/fs/xattr", {
      body: { path, name, value, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  async getXattr(path: string, name: string, opts?: { branch?: string }): Promise<string | null> {
    const res = await this.requestJson<{ value: string | null }>("GET", "/fs/xattr", {
      params: { path, name, branch: opts?.branch ?? this.defaultBranch },
    });
    return res.value;
  }

  async listXattr(path: string, opts?: { branch?: string }): Promise<Record<string, string>> {
    const res = await this.requestJson<{ attributes: Record<string, string> }>("GET", "/fs/xattr", {
      params: { path, branch: opts?.branch ?? this.defaultBranch },
    });
    return res.attributes;
  }

  async removeXattr(path: string, name: string, opts?: { branch?: string }): Promise<void> {
    await this.requestJson("POST", "/fs/xattr", {
      body: { path, name, remove: true, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  stat(path: string, opts?: { branch?: string }): Promise<Stat> {
    return this.requestJson("GET", "/fs/stat", {
      params: { path, branch: opts?.branch ?? this.defaultBranch, follow: true },
    });
  }

  lstat(path: string, opts?: { branch?: string }): Promise<Stat> {
    return this.requestJson("GET", "/fs/stat", {
      params: { path, branch: opts?.branch ?? this.defaultBranch, follow: false },
    });
  }

  async readlink(path: string, opts?: { branch?: string }): Promise<string> {
    const res = await this.requestJson<{ target: string }>("GET", "/fs/readlink", {
      params: { path, branch: opts?.branch ?? this.defaultBranch },
    });
    return res.target;
  }

  async readdir(path = "/", opts?: { branch?: string }): Promise<Dirent[]> {
    const res = await this.requestJson<{ entries: Dirent[] }>("GET", "/fs/ls", {
      params: { path, branch: opts?.branch ?? this.defaultBranch },
    });
    return res.entries;
  }

  mkdir(path: string, opts?: { branch?: string; recursive?: boolean; mode?: number }): Promise<Stat> {
    return this.requestJson("POST", "/fs/mkdir", {
      body: { path, branch: opts?.branch ?? this.defaultBranch, recursive: opts?.recursive ?? true, mode: opts?.mode },
    });
  }

  async rmdir(path: string, opts?: { branch?: string }): Promise<void> {
    await this.requestJson("POST", "/fs/rmdir", {
      body: { path, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  async rm(path: string, opts?: { branch?: string; recursive?: boolean; force?: boolean }): Promise<void> {
    await this.requestJson("DELETE", "/fs/file", {
      params: { path, branch: opts?.branch ?? this.defaultBranch, recursive: opts?.recursive, force: opts?.force },
    });
  }

  async rename(from: string, to: string, opts?: { branch?: string }): Promise<void> {
    await this.requestJson("POST", "/fs/rename", {
      body: { from, to, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  copyFile(from: string, to: string, opts?: { branch?: string; createParents?: boolean }): Promise<Stat> {
    return this.requestJson("POST", "/fs/copy", {
      body: { from, to, branch: opts?.branch ?? this.defaultBranch, createParents: opts?.createParents ?? true },
    });
  }

  symlink(target: string, path: string, opts?: { branch?: string }): Promise<Stat> {
    return this.requestJson("POST", "/fs/link", {
      body: { target, path, symbolic: true, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  link(target: string, path: string, opts?: { branch?: string }): Promise<Stat> {
    return this.requestJson("POST", "/fs/link", {
      body: { target, path, symbolic: false, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  chmod(path: string, mode: number, opts?: { branch?: string }): Promise<Stat> {
    return this.requestJson("POST", "/fs/chmod", {
      body: { path, mode, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  /* ==================== Search, Branching, Snapshots, Locks, GC ==================== */

  async find(
    rootPath = "/",
    opts?: { branch?: string; pattern?: string; type?: "file" | "dir" | "symlink"; maxDepth?: number },
  ): Promise<Dirent[]> {
    const res = await this.requestJson<{ entries: Dirent[] }>("GET", "/fs/find", {
      params: { path: rootPath, branch: opts?.branch ?? this.defaultBranch, pattern: opts?.pattern, type: opts?.type, maxDepth: opts?.maxDepth },
    });
    return res.entries;
  }

  async grep(
    pattern: string,
    opts?: { branch?: string; rootPath?: string; glob?: string; ignoreCase?: boolean; maxMatches?: number },
  ): Promise<GrepMatch[]> {
    const res = await this.requestJson<{ matches: GrepMatch[] }>("GET", "/fs/grep", {
      params: {
        pattern,
        path: opts?.rootPath ?? "/",
        branch: opts?.branch ?? this.defaultBranch,
        glob: opts?.glob,
        ignoreCase: opts?.ignoreCase,
        maxMatches: opts?.maxMatches,
      },
    });
    return res.matches;
  }

  async tree(rootPath = "/", opts?: { branch?: string; maxDepth?: number }): Promise<string> {
    const res = await this.requestJson<{ tree: string }>("GET", "/fs/tree", {
      params: { path: rootPath, branch: opts?.branch ?? this.defaultBranch, maxDepth: opts?.maxDepth },
    });
    return res.tree;
  }

  async listBranches(): Promise<BranchInfo[]> {
    return (await this.requestJson<{ branches: BranchInfo[] }>("GET", "/branches")).branches;
  }

  fork(newBranch: string, sourceBranch = this.defaultBranch): Promise<BranchInfo> {
    return this.requestJson("POST", "/branches/fork", { body: { sourceBranch, newBranch } });
  }

  async deleteBranch(name: string): Promise<void> {
    await this.requestJson("DELETE", `/branches/${encodeURIComponent(name)}`);
  }

  async listSnapshots(): Promise<SnapshotInfo[]> {
    return (await this.requestJson<{ snapshots: SnapshotInfo[] }>("GET", "/snapshots")).snapshots;
  }

  snapshot(name: string, opts?: { branch?: string; message?: string }): Promise<SnapshotInfo> {
    return this.requestJson("POST", "/snapshots", {
      body: { name, branch: opts?.branch ?? this.defaultBranch, message: opts?.message ?? "" },
    });
  }

  restore(name: string): Promise<SnapshotInfo> {
    return this.requestJson("POST", "/snapshots/restore", { body: { name } });
  }

  async diff(from: string, to: string): Promise<DiffEntry[]> {
    return (await this.requestJson<{ changes: DiffEntry[] }>("GET", "/diff", { params: { from, to } })).changes;
  }

  async merge(
    sourceBranch: string,
    targetBranch = this.defaultBranch,
    strategy: "abort" | "ours" | "theirs" = "abort",
  ): Promise<MergeResult> {
    const res = await this.fetchFn(this.wsUrl("/branches/merge"), {
      method: "POST",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ sourceBranch, targetBranch, strategy }),
    });
    return (await res.json()) as MergeResult;
  }

  flock(path: string, mode: "shared" | "exclusive", opts?: { ttlMs?: number; branch?: string }): Promise<LockInfo> {
    return this.requestJson("POST", "/locks", {
      body: { path, mode, ttlMs: opts?.ttlMs, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  async funlock(path: string, opts?: { branch?: string }): Promise<void> {
    await this.requestJson("DELETE", "/locks", {
      params: { path, branch: opts?.branch ?? this.defaultBranch },
    });
  }

  statfs(branch = this.defaultBranch): Promise<StatFs> {
    return this.requestJson("GET", "/statfs", { params: { branch } });
  }

  async audit(opts?: { limit?: number; agent?: string; branch?: string }): Promise<AuditEvent[]> {
    return (await this.requestJson<{ events: AuditEvent[] }>("GET", "/audit", { params: opts })).events;
  }

  gc(gracePeriodMs?: number): Promise<GcReport> {
    return this.requestJson("POST", "/gc", { body: { gracePeriodMs } });
  }

  /** Direct Streamable HTTP MCP JSON-RPC call against `/mcp?workspace=...`. */
  async mcpCall<T = unknown>(toolName: string, args: Record<string, unknown> = {}): Promise<T> {
    const u = new URL(`${this.baseUrl}/mcp`);
    u.searchParams.set("workspace", this.workspace);
    const res = await this.fetchFn(u.toString(), {
      method: "POST",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    });
    const json = (await res.json()) as {
      result?: { structuredContent?: unknown; content?: { text: string }[]; isError?: boolean; _meta?: Record<string, unknown> };
      error?: { code: number; message: string; data?: unknown };
    };
    if (json.error) throw mcpErrorFrom(json.error.message, json.error.data);
    if (json.result?.isError) throw mcpErrorFrom(json.result.content?.[0]?.text ?? "tool call failed", json.result.structuredContent);
    // Lists and plain values arrive wrapped in an object; hand back what the tool returned,
    // so a remote call gives the same shape as a local createToolExecutor call.
    return unwrapToolResult(json.result) as T;
  }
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

import { AgentMemory, type MemoryTier } from "./memory.ts";
import { PosixError, type ActorContext } from "./posix.ts";
import { checkToolArgs, McpInvalidParamsError, McpUnknownToolError, type ArgSchema } from "./tool-args.ts";
import type { LinuxVfsEngine } from "./vfs.ts";

/**
 * Spec-compliant Streamable HTTP MCP Server (JSON-RPC 2.0, protocol 2025-03-26).
 * Single canonical operation registry powering MCP, OpenAI, Anthropic, Vercel AI SDK,
 * and LangChain adapters with zero duplication.
 */

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDef {
  name: string;
  category: "read" | "write" | "search" | "branch" | "memory" | "admin";
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDef[] = [
  // ---------- Read & Inspection ----------
  {
    name: "fs_cat",
    category: "read",
    description: "Read a file's text or an exact 1-indexed line range [startLine..endLine] with optional line numbers (Linux cat/nl/sed).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute POSIX file path" },
        startLine: { type: "integer", minimum: 0, description: "1-indexed start line (default: 1)" },
        endLine: { type: "integer", minimum: 0, description: "1-indexed inclusive end line" },
        numberLines: { type: "boolean", description: "Prefix each line with its line number" },
        branch: { type: "string" },
      },
      required: ["path"],
    },
  },
  {
    name: "fs_read",
    category: "read",
    description: "Read a file, or the byte range [offset, offset+length) via POSIX pread, as UTF-8 text or, with encoding base64, as { encoding, size, data } for binary files.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        length: { type: "integer", minimum: 0 },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "utf8 (default) or base64 for binary data" },
        branch: { type: "string" },
      },
      required: ["path"],
    },
  },
  {
    name: "fs_head",
    category: "read",
    description: "Read the first N lines of a file (Linux head -n).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        lines: { type: "integer", minimum: 0, description: "Number of lines (default: 20)" },
        numberLines: { type: "boolean" },
        branch: { type: "string" },
      },
      required: ["path"],
    },
  },
  {
    name: "fs_tail",
    category: "read",
    description: "Read the last N lines of a file (Linux tail -n).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        lines: { type: "integer", minimum: 0, description: "Number of lines (default: 20)" },
        numberLines: { type: "boolean" },
        branch: { type: "string" },
      },
      required: ["path"],
    },
  },
  {
    name: "fs_wc",
    category: "read",
    description:
      "Count lines, words, bytes and characters in a file (Linux wc). lines counts a last line without a newline too; newlines is what POSIX wc -l prints.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, branch: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "fs_batch_read",
    category: "read",
    description: "Read multiple files in parallel with bounded concurrency.",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" } },
        concurrency: { type: "integer", minimum: 1, maximum: 64 },
        branch: { type: "string" },
      },
      required: ["paths"],
    },
  },
  {
    name: "fs_stat",
    category: "read",
    description: "Return POSIX inode metadata (ino, mode, size, nlink, version, contentHash, storage tier).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        followSymlinks: { type: "boolean" },
        branch: { type: "string" },
      },
      required: ["path"],
    },
  },
  {
    name: "fs_ls",
    category: "read",
    description: "List directory entries with POSIX mode strings, sizes, and inode numbers (Linux ls).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, branch: { type: "string" } },
    },
  },
  {
    name: "fs_tree",
    category: "read",
    description: "Render an ASCII directory tree (Linux tree).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, maxDepth: { type: "integer", minimum: 0 }, branch: { type: "string" } },
    },
  },
  {
    name: "fs_du",
    category: "read",
    description: "Summarize byte and file usage per subdirectory (Linux du).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, maxDepth: { type: "integer", minimum: 0 }, branch: { type: "string" } },
    },
  },
  {
    name: "fs_diff_files",
    category: "read",
    description: "Compute a unified line-by-line diff between two files (or the same file across two branches).",
    inputSchema: {
      type: "object",
      properties: {
        pathA: { type: "string" },
        pathB: { type: "string" },
        branchA: { type: "string" },
        branchB: { type: "string" },
      },
      required: ["pathA", "pathB"],
    },
  },

  // ---------- Write & Surgical Line Editing ----------
  {
    name: "fs_write",
    category: "write",
    description: "Write a file (inline SQLite <=16KiB, FastCDC R2 CAS >16KiB) with optional optimistic version check and idempotencyKey. Content is UTF-8 text, or base64 with encoding base64. With offset, writes those bytes at that position (POSIX pwrite) and keeps the rest of the file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "utf8 (default) or base64 for binary data" },
        offset: { type: "integer", minimum: 0, description: "Byte offset for a positional write (pwrite)" },
        createParents: { type: "boolean" },
        expectedVersion: { type: "integer", minimum: 0 },
        idempotencyKey: { type: "string" },
        mode: { type: "integer", minimum: 0, maximum: 0o7777 },
        branch: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "fs_batch_write",
    category: "write",
    description: "Write multiple files in parallel.",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          items: {
            type: "object",
            properties: { path: { type: "string" }, content: { type: "string" }, mode: { type: "integer", minimum: 0, maximum: 0o7777 } },
            required: ["path", "content"],
          },
        },
        concurrency: { type: "integer", minimum: 1, maximum: 64 },
        branch: { type: "string" },
      },
      required: ["files"],
    },
  },
  {
    name: "fs_touch",
    category: "write",
    description: "Create an empty file if missing, or update timestamps on an existing file (Linux touch).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, branch: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "fs_append",
    category: "write",
    description: "Append UTF-8 text, or base64 bytes with encoding base64, to a file (creating it if missing).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" }, encoding: { type: "string", enum: ["utf8", "base64"], description: "utf8 (default) or base64 for binary data" }, branch: { type: "string" } },
      required: ["path", "content"],
    },
  },
  {
    name: "fs_edit",
    category: "write",
    description: "Atomically replace target text inside a file with optimistic version verification and optional idempotencyKey.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        oldString: { type: "string" },
        newString: { type: "string" },
        replaceAll: { type: "boolean" },
        expectedVersion: { type: "integer", minimum: 0 },
        idempotencyKey: { type: "string" },
        branch: { type: "string" },
      },
      required: ["path", "oldString", "newString"],
    },
  },
  {
    name: "fs_edit_lines",
    category: "write",
    description: "Replace an exact 1-indexed line range [startLine..endLine] with new content atomically. An empty range (endLine = startLine - 1, up to one past the last line) inserts; an endLine past the end stops at the last line.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer", minimum: 0 },
        endLine: { type: "integer", minimum: 0 },
        replacement: { type: "string" },
        expectedVersion: { type: "integer", minimum: 0 },
        idempotencyKey: { type: "string" },
        branch: { type: "string" },
      },
      required: ["path", "startLine", "endLine", "replacement"],
    },
  },
  {
    name: "fs_insert_lines",
    category: "write",
    description: "Insert lines after a 1-indexed line number (use afterLine=0 to prepend at top).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        afterLine: { type: "integer", minimum: 0 },
        content: { type: "string" },
        branch: { type: "string" },
      },
      required: ["path", "afterLine", "content"],
    },
  },
  {
    name: "fs_delete_lines",
    category: "write",
    description: "Delete exact 1-indexed lines [startLine..endLine] from a file. The range must hold at least one line; an endLine past the end stops at the last line.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer", minimum: 0 },
        endLine: { type: "integer", minimum: 0 },
        branch: { type: "string" },
      },
      required: ["path", "startLine", "endLine"],
    },
  },
  {
    name: "fs_copy_lines",
    category: "write",
    description: "Copy lines [startLine..endLine] from srcPath into dstPath (overwrite, append, or insert after a line; works across branches). The range must hold at least one line; an endLine past the end stops at the last line.",
    inputSchema: {
      type: "object",
      properties: {
        srcPath: { type: "string" },
        dstPath: { type: "string" },
        startLine: { type: "integer", minimum: 0 },
        endLine: { type: "integer", minimum: 0 },
        insertMode: { type: "string", enum: ["overwrite", "append", "insert"] },
        insertAfterLine: { type: "integer", minimum: 0 },
        sourceBranch: { type: "string" },
        targetBranch: { type: "string" },
      },
      required: ["srcPath", "dstPath", "startLine", "endLine"],
    },
  },
  {
    name: "fs_replace_in_files",
    category: "write",
    description: "Search-and-replace across multiple workspace files matching a glob, with optional dryRun preview.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        replacement: { type: "string" },
        rootPath: { type: "string" },
        glob: { type: "string" },
        regex: { type: "boolean" },
        ignoreCase: { type: "boolean" },
        dryRun: { type: "boolean" },
        branch: { type: "string" },
      },
      required: ["pattern", "replacement"],
    },
  },
  {
    name: "fs_mkdir",
    category: "write",
    description: "Create a directory (supports recursive mkdir -p).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        recursive: { type: "boolean" },
        mode: { type: "integer", minimum: 0, maximum: 0o7777 },
        branch: { type: "string" },
      },
      required: ["path"],
    },
  },
  {
    name: "fs_rm",
    category: "write",
    description: "Remove a file, symlink, or directory (supports recursive and force).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, recursive: { type: "boolean" }, force: { type: "boolean" }, branch: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "fs_mv",
    category: "write",
    description: "Atomically rename or move a file or directory.",
    inputSchema: {
      type: "object",
      properties: { from: { type: "string" }, to: { type: "string" }, branch: { type: "string" } },
      required: ["from", "to"],
    },
  },
  {
    name: "fs_cp",
    category: "write",
    description: "Instant O(1) Copy-on-Write file copy sharing immutable R2 CAS chunks.",
    inputSchema: {
      type: "object",
      properties: { from: { type: "string" }, to: { type: "string" }, createParents: { type: "boolean" }, branch: { type: "string" } },
      required: ["from", "to"],
    },
  },
  {
    name: "fs_ln",
    category: "write",
    description: "Create a POSIX symbolic link (default) or hardlink.",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string" }, path: { type: "string" }, symbolic: { type: "boolean" }, branch: { type: "string" } },
      required: ["target", "path"],
    },
  },
  {
    name: "fs_chmod",
    category: "write",
    description: "Change POSIX permission bits on a file or directory.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, mode: { type: "integer", minimum: 0, maximum: 0o7777 }, branch: { type: "string" } },
      required: ["path", "mode"],
    },
  },
  {
    name: "fs_prepend",
    category: "write",
    description: "Prepend UTF-8 text to the start of a file (creating it if missing).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        expectedVersion: { type: "integer", minimum: 0 },
        idempotencyKey: { type: "string" },
        branch: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "fs_move_lines",
    category: "write",
    description: "Move 1-indexed lines [startLine..endLine] from srcPath into dstPath (same file or cross-file). The range must hold at least one line; an endLine past the end stops at the last line. Within one file, the lines cannot move to a place inside themselves.",
    inputSchema: {
      type: "object",
      properties: {
        srcPath: { type: "string" },
        dstPath: { type: "string" },
        startLine: { type: "integer", minimum: 0 },
        endLine: { type: "integer", minimum: 0 },
        insertMode: { type: "string", enum: ["overwrite", "append", "insert"] },
        insertAfterLine: { type: "integer", minimum: 0 },
        idempotencyKey: { type: "string" },
        branch: { type: "string" },
      },
      required: ["srcPath", "dstPath", "startLine", "endLine"],
    },
  },
  {
    name: "fs_preview_patch",
    category: "read",
    description: "Verify and preview applying a unified diff patch (@@ -a,b +c,d @@) without modifying the file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, patch: { type: "string" }, branch: { type: "string" } },
      required: ["path", "patch"],
    },
  },
  {
    name: "fs_apply_patch",
    category: "write",
    description: "Atomically verify and apply a unified diff patch with expectedVersion conflict detection and optional idempotencyKey.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        patch: { type: "string" },
        expectedVersion: { type: "integer", minimum: 0 },
        idempotencyKey: { type: "string" },
        branch: { type: "string" },
      },
      required: ["path", "patch"],
    },
  },
  {
    name: "fs_checksum",
    category: "read",
    description: "Compute SHA-256 content integrity digest for a file, optionally verifying against expectedSha256.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, expectedSha256: { type: "string" }, branch: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "fs_list_versions",
    category: "read",
    description: "List historical versions of a file recorded in immutable MVCC inode history.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, limit: { type: "integer", minimum: 0 }, branch: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "fs_restore_version",
    category: "write",
    description: "Restore a historical version of a file as a new forward revision without losing history.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        version: { type: "integer", minimum: 1 },
        expectedVersion: { type: "integer", minimum: 0 },
        branch: { type: "string" },
      },
      required: ["path", "version"],
    },
  },
  {
    name: "fs_trash",
    category: "write",
    description: "Reversibly delete a file or directory to trash so it can be restored later.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, branch: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "fs_list_trash",
    category: "read",
    description: "List recoverable items currently in the branch trash.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 0 }, branch: { type: "string" } },
    },
  },
  {
    name: "fs_restore_trash",
    category: "write",
    description: "Restore a previously trashed file or directory back to its original or custom path.",
    inputSchema: {
      type: "object",
      properties: { trashId: { type: "string" }, restorePath: { type: "string" } },
      required: ["trashId"],
    },
  },
  {
    name: "fs_setfattr",
    category: "write",
    description: "Set or remove a custom POSIX extended attribute on a file or directory.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        name: { type: "string" },
        value: { type: "string", description: "Attribute value (omit or set remove=true to delete)" },
        remove: { type: "boolean" },
        branch: { type: "string" },
      },
      required: ["path", "name"],
    },
  },
  {
    name: "fs_getfattr",
    category: "read",
    description: "Read one extended attribute or list all extended attributes on a file or directory.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, name: { type: "string" }, branch: { type: "string" } },
      required: ["path"],
    },
  },

  // ---------- Layer-by-Layer Parallel Search & Occurrences ----------
  {
    name: "fs_search",
    category: "search",
    description: "Resource-aware 4-layer parallel search (L0:cwd + L1:tree + L2:D1 FTS5 + L3:bounded R2 deep scan) with mode, structured filters, and usage telemetry.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        cwd: { type: "string", description: "Current working directory for L0 proximity boost" },
        pathPrefix: { type: "string" },
        mode: { type: "string", enum: ["quick", "balanced", "deep", "adaptive"] },
        glob: { type: "string" },
        extensions: { type: "array", items: { type: "string" } },
        exclude: { type: "array", items: { type: "string" } },
        minSize: { type: "integer", minimum: 0 },
        maxSize: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 0 },
        deepScan: { type: "boolean" },
        deadlineMs: { type: "integer", minimum: 0 },
        maxScanBytes: { type: "integer", minimum: 0 },
        maxStorageRequests: { type: "integer", minimum: 0 },
        branch: { type: "string" },
      },
      required: ["query"],
    },
  },
  {
    name: "fs_search_occurrences",
    category: "search",
    description: "Find every occurrence of a literal or regex pattern across a file or directory tree in parallel, with line/column numbers and surrounding context lines (grep -n -C).",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string", description: "Optional single file or directory path" },
        glob: { type: "string" },
        regex: { type: "boolean" },
        ignoreCase: { type: "boolean" },
        contextLines: { type: "integer", minimum: 0 },
        maxMatches: { type: "integer", minimum: 0 },
        branch: { type: "string" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "fs_grep",
    category: "search",
    description: "Search file contents by regex pattern (Linux grep).",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        rootPath: { type: "string" },
        glob: { type: "string" },
        ignoreCase: { type: "boolean" },
        maxMatches: { type: "integer", minimum: 0 },
        branch: { type: "string" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "fs_find",
    category: "search",
    description: "Recursively find files, directories, or symlinks matching an optional glob pattern.",
    inputSchema: {
      type: "object",
      properties: {
        rootPath: { type: "string" },
        pattern: { type: "string" },
        type: { type: "string", enum: ["file", "dir", "symlink"] },
        maxDepth: { type: "integer", minimum: 0 },
        branch: { type: "string" },
      },
    },
  },

  // ---------- Git-Like O(1) CoW Branching, Snapshots & Merge ----------
  {
    name: "fs_fork",
    category: "branch",
    description: "Create an instant O(1) Copy-on-Write branch fork for isolated parallel agent work.",
    inputSchema: {
      type: "object",
      properties: { sourceBranch: { type: "string" }, newBranch: { type: "string" } },
      required: ["newBranch"],
    },
  },
  {
    name: "fs_snapshot",
    category: "branch",
    description: "Create an instant O(1) immutable named snapshot of a branch.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, branch: { type: "string" }, message: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "fs_restore",
    category: "branch",
    description: "Roll back a branch to a previously created named snapshot.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "fs_branches",
    category: "branch",
    description: "List branches with their parent, fork depth and head (only the branches this key may use).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "fs_delete_branch",
    category: "branch",
    description: "Delete a branch (not the default branch). Its files stay reachable from other branches that share them.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "fs_snapshots",
    category: "branch",
    description: "List named snapshots with their branch and commit (only on branches this key may use).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "fs_diff",
    category: "branch",
    description: "Diff file-level changes between two branches or snapshots (only paths this key may read).",
    inputSchema: {
      type: "object",
      properties: { from: { type: "string" }, to: { type: "string" } },
      required: ["from", "to"],
    },
  },
  {
    name: "fs_merge",
    category: "branch",
    description: "Three-way path-level merge with structured conflict reporting.",
    inputSchema: {
      type: "object",
      properties: {
        sourceBranch: { type: "string" },
        targetBranch: { type: "string" },
        strategy: { type: "string", enum: ["abort", "ours", "theirs"] },
      },
      required: ["sourceBranch", "targetBranch"],
    },
  },

  // ---------- Agent Long-Term Memory (Linux FS Brain) ----------
  {
    name: "memory_remember",
    category: "memory",
    description: "Store a structured Markdown memory in episodic, semantic, procedural, or working tier.",
    inputSchema: {
      type: "object",
      properties: {
        tier: { type: "string", enum: ["episodic", "semantic", "procedural", "working"] },
        key: { type: "string", description: "Short topic/event identifier" },
        content: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        source: { type: "string" },
        confidence: { type: "number" },
        branch: { type: "string" },
      },
      required: ["tier", "key", "content"],
    },
  },
  {
    name: "memory_recall",
    category: "memory",
    description: "Recall relevant memories using 4-layer parallel search across agent memory tiers.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        tier: { type: "string", enum: ["episodic", "semantic", "procedural", "working"] },
        limit: { type: "integer", minimum: 0 },
        includeSuperseded: { type: "boolean", description: "Also return memories that a newer one superseded" },
        branch: { type: "string" },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_start_session",
    category: "memory",
    description: "Start an isolated memory session: an O(1) fork named after sessionId. Work there, then memory_consolidate merges it back.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, fromBranch: { type: "string" } },
      required: ["sessionId"],
    },
  },
  {
    name: "memory_consolidate",
    category: "memory",
    description: "Checkpoint the target branch, then merge a session branch into it with the given conflict strategy.",
    inputSchema: {
      type: "object",
      properties: {
        sessionBranch: { type: "string" },
        targetBranch: { type: "string" },
        strategy: { type: "string", enum: ["abort", "ours", "theirs"] },
      },
      required: ["sessionBranch"],
    },
  },
  {
    name: "memory_checkpoint",
    category: "memory",
    description: "Create an instant O(1) memory snapshot before risky agent reasoning or writes.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, message: { type: "string" }, branch: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "memory_rollback",
    category: "memory",
    description: "Instantly roll back agent memory to a named checkpoint.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "memory_list",
    category: "memory",
    description: "List stored agent memory files across all tiers or a single tier.",
    inputSchema: {
      type: "object",
      properties: {
        tier: { type: "string", enum: ["episodic", "semantic", "procedural", "working"] },
        branch: { type: "string" },
      },
    },
  },
  {
    name: "memory_supersede",
    category: "memory",
    description: "Supersede an outdated memory file with a newer record while recording provenance xattrs.",
    inputSchema: {
      type: "object",
      properties: {
        oldPath: { type: "string" },
        tier: { type: "string", enum: ["episodic", "semantic", "procedural", "working"] },
        key: { type: "string" },
        content: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        source: { type: "string" },
        confidence: { type: "number" },
        branch: { type: "string" },
      },
      required: ["oldPath", "tier", "key", "content"],
    },
  },

  // ---------- Telemetry & Audit ----------
  {
    name: "fs_truncate",
    category: "write",
    description: "Truncate or extend a file to exactly length bytes (POSIX truncate); extending pads with zero bytes.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, length: { type: "integer", minimum: 0 }, branch: { type: "string" } },
      required: ["path", "length"],
    },
  },
  {
    name: "fs_rmdir",
    category: "write",
    description: "Remove an empty directory (POSIX rmdir); fails with ENOTEMPTY otherwise.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, branch: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "fs_readlink",
    category: "read",
    description: "Return the target a symlink points to (POSIX readlink).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, branch: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "fs_chown",
    category: "write",
    description: "Set a file's numeric owner and group (POSIX chown).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        uid: { type: "integer", minimum: 0 },
        gid: { type: "integer", minimum: 0 },
        branch: { type: "string" },
      },
      required: ["path", "uid", "gid"],
    },
  },
  {
    name: "fs_lock",
    category: "write",
    description: "Take a shared or exclusive advisory lock on a path with a TTL, or release yours with mode unlock (POSIX flock).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        mode: { type: "string", enum: ["shared", "exclusive", "unlock"] },
        ttlMs: { type: "integer", minimum: 1 },
        branch: { type: "string" },
      },
      required: ["path", "mode"],
    },
  },
  {
    name: "fs_statfs",
    category: "admin",
    description: "Return filesystem & CAS deduplication telemetry (branches, files, physical vs logical bytes, dedup %). Needs an admin key.",
    inputSchema: {
      type: "object",
      properties: { branch: { type: "string" } },
    },
  },
  {
    name: "fs_audit",
    category: "admin",
    description: "Retrieve per-agent audit log events. Needs an admin key.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 0 }, agent: { type: "string" }, branch: { type: "string" } },
    },
  },
  {
    name: "fs_gc",
    category: "admin",
    description: "Garbage-collect chunks no branch, snapshot or version still references, older than the grace period. Needs the admin scope.",
    inputSchema: {
      type: "object",
      properties: { gracePeriodMs: { type: "integer", minimum: 0 } },
    },
  },
];

/** Default cap on the number of calls in one JSON-RPC batch. */
export const DEFAULT_MCP_MAX_BATCH = 100;
/** Default number of calls from one batch that run at the same time. */
export const DEFAULT_MCP_BATCH_CONCURRENCY = 8;

/** Limits a transport applies to one incoming JSON-RPC message. */
export interface McpMessageLimits {
  /** Largest batch accepted; a bigger one is refused whole with -32600. Default 100. */
  maxBatch?: number;
  /** Calls from one batch in flight at once; results keep the batch order. Default 8. */
  batchConcurrency?: number;
}

/** Runs fn over items with at most `limit` calls pending, keeping results in input order. */
async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  const n = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

/** JSON-RPC 2.0 error codes used before a request reaches a method. */
export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_INVALID_PARAMS = -32602;

type JsonRpcId = string | number | null;

function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** The response for a body that is not valid JSON. Transports send it as is. */
export function jsonRpcParseError(detail?: string): JsonRpcResponse {
  return rpcError(null, JSONRPC_PARSE_ERROR, detail ? `Parse error: ${detail}` : "Parse error");
}

function isValidId(v: unknown): v is JsonRpcId {
  return v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
}

/**
 * Checks one JSON-RPC 2.0 request object. Returns the error response to send when it
 * is malformed, or null when it can be dispatched. The id is echoed back when it is a
 * valid id, as the spec asks, and is null otherwise.
 */
function invalidRequest(msg: unknown): JsonRpcResponse | null {
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
    return rpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request: expected a JSON-RPC 2.0 request object");
  }
  const m = msg as Record<string, unknown>;
  const id = "id" in m && isValidId(m.id) ? m.id : null;
  if ("id" in m && !isValidId(m.id)) {
    return rpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request: id must be a string, a number or null");
  }
  if (m.jsonrpc !== "2.0") {
    return rpcError(id, JSONRPC_INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"');
  }
  if (typeof m.method !== "string" || m.method.length === 0) {
    return rpcError(id, JSONRPC_INVALID_REQUEST, "Invalid Request: method must be a non-empty string");
  }
  if ("params" in m && m.params !== undefined) {
    if (typeof m.params !== "object" || m.params === null) {
      return rpcError(id, JSONRPC_INVALID_REQUEST, "Invalid Request: params must be an object or an array");
    }
    if (Array.isArray(m.params)) {
      return rpcError(id, JSONRPC_INVALID_PARAMS, "Invalid params: MCP methods take named params (an object)");
    }
  }
  return null;
}

/**
 * Handles one parsed JSON-RPC 2.0 message as it came off the wire: a single request,
 * a notification, or a batch. Never throws for a malformed message; it answers with
 * the JSON-RPC error instead, so one bad body cannot take a server down.
 *
 * Returns what to send back: a response, an array of responses for a batch, or null
 * when nothing should be sent (a notification, or a batch of only notifications).
 * Transports parse the body themselves and send `jsonRpcParseError()` when that fails.
 */
export async function handleMcpMessage(
  vfs: LinuxVfsEngine,
  body: unknown,
  actor?: ActorContext,
  limits: McpMessageLimits = {},
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  const one = async (msg: unknown): Promise<JsonRpcResponse | null> => {
    const bad = invalidRequest(msg);
    if (bad) return bad;
    const req = msg as JsonRpcRequest & Record<string, unknown>;
    const isNotification = !("id" in req);
    const res = await handleMcpRequest(vfs, req, actor);
    return isNotification ? null : res;
  };
  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request: empty batch");
    const maxBatch = limits.maxBatch ?? DEFAULT_MCP_MAX_BATCH;
    if (body.length > maxBatch) {
      // Refuse the whole batch before running any of it, so a huge batch costs nothing.
      return rpcError(null, JSONRPC_INVALID_REQUEST, `Invalid Request: batch of ${body.length} exceeds the limit of ${maxBatch}`);
    }
    const results = await mapBounded(body, limits.batchConcurrency ?? DEFAULT_MCP_BATCH_CONCURRENCY, one);
    const out = results.filter((r): r is JsonRpcResponse => r !== null);
    return out.length > 0 ? out : null;
  }
  return one(body);
}

export async function handleMcpRequest(
  vfs: LinuxVfsEngine,
  req: JsonRpcRequest,
  actor?: ActorContext,
): Promise<JsonRpcResponse> {
  // Called directly by embedders with whatever they parsed, so check the shape here
  // too: a null or non-object request is answered, never thrown.
  const bad = invalidRequest(req);
  if (bad) return bad;
  const id = req.id ?? null;

  try {
    switch (req.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "cloud-mcpfs", version: "1.0.0" },
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
          },
        };

      case "notifications/initialized":
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };

      case "prompts/list":
        return { jsonrpc: "2.0", id, result: { prompts: [] } };

      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: MCP_TOOLS.map(({ name, category, description, inputSchema }) => {
              const readOnly =
                category === "read" ||
                category === "search" ||
                name === "memory_recall" ||
                name === "memory_list" ||
                name === "fs_statfs" ||
                name === "fs_audit" ||
                name === "fs_diff" ||
                name === "fs_branches" ||
                name === "fs_snapshots";
              const destructive =
                name === "fs_rm" ||
                name === "fs_rmdir" ||
                name === "fs_truncate" ||
                name === "fs_delete_branch" ||
                name === "fs_gc" ||
                name === "fs_restore" ||
                name === "memory_rollback" ||
                name === "fs_delete_lines";
              const idempotent =
                readOnly ||
                name === "fs_write" ||
                name === "fs_edit" ||
                name === "fs_edit_lines" ||
                name === "fs_apply_patch" ||
                name === "fs_prepend" ||
                name === "fs_move_lines" ||
                name === "fs_chmod" ||
                name === "fs_chown" ||
                name === "fs_setfattr";
              return {
                name,
                description,
                inputSchema,
                annotations: {
                  title: name,
                  readOnlyHint: readOnly,
                  destructiveHint: destructive,
                  idempotentHint: idempotent,
                  openWorldHint: false,
                },
              };
            }),
          },
        };

      case "resources/list": {
        const files = vfs.find("/", { type: "file", actor });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            resources: files.slice(0, 200).map((f) => ({
              uri: `mcpfs://${vfs.workspaceId}/${vfs.config.defaultBranch}${f.path}`,
              name: f.path,
              mimeType: f.path.endsWith(".json") ? "application/json" : "text/plain",
            })),
          },
        };
      }

      case "resources/read": {
        const uri = String(req.params?.uri ?? "");
        const m = uri.match(/^mcpfs:\/\/[^/]+\/([^/]+)(\/.*)$/);
        if (!m) throw new PosixError("EINVAL", `invalid mcpfs resource URI '${uri}'`);
        const [, branch, path] = m;
        const text = await vfs.readText(path!, { branch: branch!, actor });
        return {
          jsonrpc: "2.0",
          id,
          result: { contents: [{ uri, mimeType: "text/plain", text }] },
        };
      }

      case "tools/call": {
        const name = req.params?.name;
        if (typeof name !== "string" || name.length === 0) {
          throw new McpUnknownToolError("Invalid params: tools/call needs a tool name string in params.name");
        }
        let data: unknown;
        try {
          data = await dispatchMcpTool(vfs, name, req.params?.arguments ?? {}, actor);
        } catch (err) {
          // Bad arguments and filesystem errors are results the model should see and act on
          // (MCP "tool execution errors", SEP-1303), not protocol failures its client swallows.
          const toolError = toolExecutionError(err);
          if (toolError) return { jsonrpc: "2.0", id, result: toolError };
          throw err;
        }
        return { jsonrpc: "2.0", id, result: toolResult(data) };
      }

      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    }
  } catch (err) {
    if (err instanceof McpInvalidParamsError) {
      return { jsonrpc: "2.0", id, error: { code: JSONRPC_INVALID_PARAMS, message: err.message, data: err.toJSON() } };
    }
    if (err instanceof PosixError) {
      // One fixed server-error code; the errno travels in data. `-32000 - errno` used to land
      // on codes MCP gives other meanings (-32002 is "resource not found" for every method).
      const code = err.code === "ENOENT" && req.method === "resources/read" ? MCP_RESOURCE_NOT_FOUND : MCPFS_SERVER_ERROR;
      return { jsonrpc: "2.0", id, error: { code, message: err.message, data: err.toJSON() } };
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : "Internal MCPFS error" },
    };
  }
}

/** MCP's code for a `resources/read` of a URI that does not exist. */
export const MCP_RESOURCE_NOT_FOUND = -32002;
/** Every other filesystem error outside a tool call; `error.data.code` / `error.data.errno` say which. */
export const MCPFS_SERVER_ERROR = -32000;

/** A tool call that failed in a way the caller can fix, as an `isError` result; null for anything else. */
function toolExecutionError(err: unknown): Record<string, unknown> | null {
  if (err instanceof McpUnknownToolError) return null;
  if (err instanceof McpInvalidParamsError || err instanceof PosixError) {
    return { content: [{ type: "text", text: err.message }], structuredContent: err.toJSON(), isError: true };
  }
  return null;
}

const MCP_TOOLS_BY_NAME = new Map(MCP_TOOLS.map((t) => [t.name, t]));


/**
 * `_meta` key that tells a client a tool's result was wrapped to fit `structuredContent`.
 * Its value is the key that holds the result: `"items"` for a list, `"value"` for anything
 * that isn't an object.
 */
export const MCPFS_WRAPPED_META = "cloud-mcpfs/wrapped";

/** What a tools/call result holds for a tool's return value. */
export interface McpToolResult {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  _meta?: { [MCPFS_WRAPPED_META]: "items" | "value" };
}

/**
 * Builds the tools/call result for a tool's return value. MCP requires `structuredContent`
 * to be a JSON object, so a list goes under `items` and a string, number, boolean or null
 * under `value`, with `_meta` naming the key so clients can unwrap it. The text block
 * carries the same result, serialized, for clients that read only text.
 */
export function toolResult(data: unknown): McpToolResult {
  const text = typeof data === "string" ? data : (JSON.stringify(data, null, 2) ?? "null");
  if (Array.isArray(data)) {
    return { content: [{ type: "text", text }], structuredContent: { items: data }, _meta: { [MCPFS_WRAPPED_META]: "items" } };
  }
  if (typeof data === "object" && data !== null) {
    return { content: [{ type: "text", text }], structuredContent: data as Record<string, unknown> };
  }
  return {
    content: [{ type: "text", text }],
    structuredContent: { value: data ?? null },
    _meta: { [MCPFS_WRAPPED_META]: "value" },
  };
}

/**
 * Turns a tools/call result back into the value the tool returned: the inverse of
 * {@link toolResult}. Results from servers that don't wrap are returned as they are.
 */
export function unwrapToolResult(result: { structuredContent?: unknown; content?: { text?: string }[]; _meta?: Record<string, unknown> } | undefined): unknown {
  if (!result) return undefined;
  const sc = result.structuredContent;
  const key = result._meta?.[MCPFS_WRAPPED_META];
  if ((key === "items" || key === "value") && typeof sc === "object" && sc !== null && key in sc) {
    return (sc as Record<string, unknown>)[key];
  }
  return sc ?? result.content?.[0]?.text;
}

/**
 * Run one MCP tool. The arguments are checked against the tool's `inputSchema`
 * first, so every caller (MCP, the SDK adapters, embedders) gets the same
 * contract: an unknown tool or a wrong argument throws `McpInvalidParamsError`
 * before anything is read or written.
 */
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Encodes bytes as standard base64 without depending on Node's Buffer (runs in Workers too). */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(out);
}

/** Decodes standard base64; whitespace is ignored and anything else that is not base64 is EINVAL. */
export function base64ToBytes(text: string, where = "base64"): Uint8Array {
  const clean = text.replace(/\s+/g, "");
  if (clean.length % 4 === 1 || !BASE64_RE.test(clean)) {
    throw new PosixError("EINVAL", `${where}: content is not valid base64`);
  }
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** A tool's `content` argument as text, or as bytes when `encoding` is base64. */
function toolContent(a: Record<string, unknown>, tool: string): string | Uint8Array {
  const content = String(a.content ?? "");
  return a.encoding === "base64" ? base64ToBytes(content, tool) : content;
}

export async function dispatchMcpTool(
  vfs: LinuxVfsEngine,
  name: string,
  args: unknown,
  actor?: ActorContext,
): Promise<unknown> {
  const def = MCP_TOOLS_BY_NAME.get(name);
  if (!def) throw new McpUnknownToolError(`Unknown tool: '${name}'`);
  const a = checkToolArgs(name, def.inputSchema as ArgSchema, args);
  const branch = typeof a.branch === "string" ? a.branch : vfs.config.defaultBranch;
  const mem = new AgentMemory(vfs);

  switch (name) {
    case "fs_cat":
      return vfs.cat(String(a.path), {
        branch,
        startLine: typeof a.startLine === "number" ? a.startLine : undefined,
        endLine: typeof a.endLine === "number" ? a.endLine : undefined,
        numberLines: Boolean(a.numberLines),
        actor,
      });
    case "fs_read": {
      const ranged = typeof a.offset === "number" || typeof a.length === "number";
      if (a.encoding === "base64") {
        const bytes = await vfs.pread(String(a.path), Number(a.offset ?? 0), typeof a.length === "number" ? a.length : undefined, { branch, actor });
        return { path: String(a.path), encoding: "base64", size: bytes.byteLength, data: bytesToBase64(bytes) };
      }
      if (ranged) {
        const bytes = await vfs.pread(String(a.path), Number(a.offset ?? 0), typeof a.length === "number" ? a.length : undefined, { branch, actor });
        return new TextDecoder().decode(bytes);
      }
      return vfs.readText(String(a.path), { branch, actor });
    }
    case "fs_head":
      return vfs.head(String(a.path), typeof a.lines === "number" ? a.lines : 20, { branch, numberLines: Boolean(a.numberLines), actor });
    case "fs_tail":
      return vfs.tail(String(a.path), typeof a.lines === "number" ? a.lines : 20, { branch, numberLines: Boolean(a.numberLines), actor });
    case "fs_wc":
      return vfs.wc(String(a.path), { branch, actor });
    case "fs_batch_read":
      return vfs.batchRead((a.paths as string[]) ?? [], {
        branch,
        concurrency: typeof a.concurrency === "number" ? a.concurrency : undefined,
        actor,
      });
    case "fs_batch_write":
      return vfs.batchWrite((a.files as { path: string; content: string; mode?: number }[]) ?? [], {
        branch,
        concurrency: typeof a.concurrency === "number" ? a.concurrency : undefined,
        actor,
      });
    case "fs_touch":
      return vfs.touch(String(a.path), { branch, actor });
    case "fs_write": {
      const content = toolContent(a, "fs_write");
      const opts = {
        branch,
        createParents: Boolean(a.createParents ?? true),
        expectedVersion: typeof a.expectedVersion === "number" ? a.expectedVersion : undefined,
        idempotencyKey: typeof a.idempotencyKey === "string" ? a.idempotencyKey : undefined,
        mode: typeof a.mode === "number" ? a.mode : undefined,
        actor,
      };
      if (typeof a.offset === "number") {
        const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
        return vfs.pwrite(String(a.path), bytes, a.offset, opts);
      }
      return vfs.writeFile(String(a.path), content, opts);
    }
    case "fs_edit":
      return vfs.editFile(String(a.path), String(a.oldString), String(a.newString), {
        branch,
        replaceAll: Boolean(a.replaceAll),
        expectedVersion: typeof a.expectedVersion === "number" ? a.expectedVersion : undefined,
        idempotencyKey: typeof a.idempotencyKey === "string" ? a.idempotencyKey : undefined,
        actor,
      });
    case "fs_edit_lines":
      return vfs.editLines(String(a.path), {
        branch,
        startLine: Number(a.startLine),
        endLine: Number(a.endLine),
        replacement: String(a.replacement ?? ""),
        expectedVersion: typeof a.expectedVersion === "number" ? a.expectedVersion : undefined,
        idempotencyKey: typeof a.idempotencyKey === "string" ? a.idempotencyKey : undefined,
        actor,
      });
    case "fs_insert_lines":
      return vfs.insertLines(String(a.path), {
        branch,
        afterLine: Number(a.afterLine ?? 0),
        content: String(a.content ?? ""),
        actor,
      });
    case "fs_delete_lines":
      return vfs.deleteLines(String(a.path), {
        branch,
        startLine: Number(a.startLine),
        endLine: Number(a.endLine),
        actor,
      });
    case "fs_copy_lines":
      return vfs.copyLines(String(a.srcPath), String(a.dstPath), {
        branch,
        startLine: Number(a.startLine),
        endLine: Number(a.endLine),
        insertMode: (a.insertMode as "overwrite" | "append" | "insert" | undefined) ?? "overwrite",
        insertAfterLine: typeof a.insertAfterLine === "number" ? a.insertAfterLine : undefined,
        sourceBranch: typeof a.sourceBranch === "string" ? a.sourceBranch : branch,
        targetBranch: typeof a.targetBranch === "string" ? a.targetBranch : branch,
        actor,
      });
    case "fs_replace_in_files":
      return vfs.replaceInFiles(String(a.pattern), String(a.replacement ?? ""), {
        branch,
        rootPath: typeof a.rootPath === "string" ? a.rootPath : "/",
        glob: typeof a.glob === "string" ? a.glob : undefined,
        regex: Boolean(a.regex),
        ignoreCase: Boolean(a.ignoreCase),
        dryRun: Boolean(a.dryRun),
        actor,
      });
    case "fs_append":
      return vfs.appendFile(String(a.path), toolContent(a, "fs_append"), { branch, createParents: true, actor });
    case "fs_stat":
      return a.followSymlinks === false ? vfs.lstat(String(a.path), { branch, actor }) : vfs.stat(String(a.path), { branch, actor });
    case "fs_ls":
      return vfs.readdir(typeof a.path === "string" ? a.path : "/", { branch, actor });
    case "fs_mkdir":
      return vfs.mkdir(String(a.path), {
        branch,
        recursive: Boolean(a.recursive ?? true),
        mode: typeof a.mode === "number" ? a.mode : undefined,
        actor,
      });
    case "fs_rmdir":
      vfs.rmdir(String(a.path), { branch, actor });
      return { ok: true, removed: String(a.path) };
    case "fs_readlink":
      return { path: String(a.path), target: vfs.readlink(String(a.path), { branch, actor }) };
    case "fs_truncate":
      return vfs.truncate(String(a.path), Number(a.length), { branch, actor });
    case "fs_chown":
      return vfs.chown(String(a.path), Number(a.uid), Number(a.gid), { branch, actor });
    case "fs_lock":
      if (a.mode === "unlock") {
        vfs.funlock(String(a.path), { branch, actor });
        return { ok: true, unlocked: String(a.path) };
      }
      return vfs.flock(String(a.path), a.mode as "shared" | "exclusive", {
        branch,
        ttlMs: typeof a.ttlMs === "number" ? a.ttlMs : undefined,
        actor,
      });
    case "fs_rm":
      vfs.rm(String(a.path), { branch, recursive: Boolean(a.recursive), force: Boolean(a.force), actor });
      return { ok: true, removed: String(a.path) };
    case "fs_mv":
      vfs.rename(String(a.from), String(a.to), { branch, actor });
      return { ok: true, from: String(a.from), to: String(a.to) };
    case "fs_cp":
      return vfs.copyFile(String(a.from), String(a.to), { branch, createParents: Boolean(a.createParents ?? true), actor });
    case "fs_ln":
      return a.symbolic === false
        ? vfs.link(String(a.target), String(a.path), { branch, actor })
        : vfs.symlink(String(a.target), String(a.path), { branch, actor });
    case "fs_chmod":
      return vfs.chmod(String(a.path), Number(a.mode), { branch, actor });
    case "fs_prepend":
      return vfs.prepend(String(a.path), String(a.content ?? ""), {
        branch,
        expectedVersion: typeof a.expectedVersion === "number" ? a.expectedVersion : undefined,
        idempotencyKey: typeof a.idempotencyKey === "string" ? a.idempotencyKey : undefined,
        actor,
      });
    case "fs_move_lines":
      return vfs.moveLines(String(a.srcPath), String(a.dstPath), {
        branch,
        startLine: Number(a.startLine),
        endLine: Number(a.endLine),
        insertMode: (a.insertMode as "overwrite" | "append" | "insert" | undefined) ?? "append",
        insertAfterLine: typeof a.insertAfterLine === "number" ? a.insertAfterLine : undefined,
        idempotencyKey: typeof a.idempotencyKey === "string" ? a.idempotencyKey : undefined,
        actor,
      });
    case "fs_preview_patch":
      return vfs.previewPatch(String(a.path), String(a.patch ?? ""), { branch, actor });
    case "fs_apply_patch":
      return vfs.applyPatch(String(a.path), String(a.patch ?? ""), {
        branch,
        expectedVersion: typeof a.expectedVersion === "number" ? a.expectedVersion : undefined,
        idempotencyKey: typeof a.idempotencyKey === "string" ? a.idempotencyKey : undefined,
        actor,
      });
    case "fs_checksum":
      return typeof a.expectedSha256 === "string"
        ? vfs.verifyChecksum(String(a.path), a.expectedSha256, { branch, actor })
        : vfs.checksum(String(a.path), { branch, actor });
    case "fs_list_versions":
      return vfs.listVersions(String(a.path), {
        branch,
        limit: typeof a.limit === "number" ? a.limit : undefined,
        actor,
      });
    case "fs_restore_version":
      return vfs.restoreVersion(String(a.path), Number(a.version), {
        branch,
        expectedVersion: typeof a.expectedVersion === "number" ? a.expectedVersion : undefined,
        actor,
      });
    case "fs_trash":
      return vfs.trash(String(a.path), { branch, actor });
    case "fs_list_trash":
      return vfs.listTrash({ branch, limit: typeof a.limit === "number" ? a.limit : undefined, actor });
    case "fs_restore_trash":
      return vfs.restoreTrash(String(a.trashId), {
        restorePath: typeof a.restorePath === "string" ? a.restorePath : undefined,
        actor,
      });
    case "fs_setfattr":
      if (a.remove || a.value === undefined) {
        vfs.removeXattr(String(a.path), String(a.name), { branch, actor });
        return { ok: true, removed: String(a.name) };
      }
      return vfs.setXattr(String(a.path), String(a.name), String(a.value), { branch, actor });
    case "fs_getfattr":
      return typeof a.name === "string"
        ? { path: String(a.path), name: a.name, value: vfs.getXattr(String(a.path), a.name, { branch, actor }) }
        : { path: String(a.path), attributes: vfs.listXattr(String(a.path), { branch, actor }) };
    case "fs_search":
      return vfs.search(String(a.query), {
        branch,
        cwd: typeof a.cwd === "string" ? a.cwd : "/",
        pathPrefix: typeof a.pathPrefix === "string" ? a.pathPrefix : undefined,
        mode: a.mode as "quick" | "balanced" | "deep" | "adaptive" | undefined,
        glob: typeof a.glob === "string" ? a.glob : undefined,
        extensions: Array.isArray(a.extensions) ? (a.extensions as string[]) : undefined,
        exclude: Array.isArray(a.exclude) ? (a.exclude as string[]) : undefined,
        minSize: typeof a.minSize === "number" ? a.minSize : undefined,
        maxSize: typeof a.maxSize === "number" ? a.maxSize : undefined,
        limit: typeof a.limit === "number" ? a.limit : undefined,
        deepScan: Boolean(a.deepScan),
        deadlineMs: typeof a.deadlineMs === "number" ? a.deadlineMs : undefined,
        maxScanBytes: typeof a.maxScanBytes === "number" ? a.maxScanBytes : undefined,
        maxStorageRequests: typeof a.maxStorageRequests === "number" ? a.maxStorageRequests : undefined,
        actor,
      });
    case "fs_search_occurrences":
      return vfs.searchOccurrences(String(a.pattern), {
        branch,
        path: typeof a.path === "string" ? a.path : undefined,
        glob: typeof a.glob === "string" ? a.glob : undefined,
        regex: a.regex !== false,
        ignoreCase: Boolean(a.ignoreCase),
        contextLines: typeof a.contextLines === "number" ? a.contextLines : 2,
        maxMatches: typeof a.maxMatches === "number" ? a.maxMatches : undefined,
        actor,
      });
    case "fs_grep":
      return vfs.grep(String(a.pattern), {
        branch,
        rootPath: typeof a.rootPath === "string" ? a.rootPath : "/",
        glob: typeof a.glob === "string" ? a.glob : undefined,
        ignoreCase: Boolean(a.ignoreCase),
        maxMatches: typeof a.maxMatches === "number" ? a.maxMatches : undefined,
        actor,
      });
    case "fs_find":
      return vfs.find(typeof a.rootPath === "string" ? a.rootPath : "/", {
        branch,
        pattern: typeof a.pattern === "string" ? a.pattern : undefined,
        type: a.type as "file" | "dir" | "symlink" | undefined,
        maxDepth: typeof a.maxDepth === "number" ? a.maxDepth : undefined,
        actor,
      });
    case "fs_tree":
      return vfs.tree(typeof a.path === "string" ? a.path : "/", {
        branch,
        maxDepth: typeof a.maxDepth === "number" ? a.maxDepth : undefined,
        actor,
      });
    case "fs_du":
      return vfs.du(typeof a.path === "string" ? a.path : "/", {
        branch,
        maxDepth: typeof a.maxDepth === "number" ? a.maxDepth : 2,
        actor,
      });
    case "fs_diff_files":
      return vfs.diffFiles(String(a.pathA), String(a.pathB), {
        branchA: typeof a.branchA === "string" ? a.branchA : branch,
        branchB: typeof a.branchB === "string" ? a.branchB : branch,
        actor,
      });
    case "fs_fork":
      return vfs.fork(typeof a.sourceBranch === "string" ? a.sourceBranch : vfs.config.defaultBranch, String(a.newBranch), { actor });
    case "fs_snapshot":
      return vfs.snapshot(String(a.name), { branch, message: typeof a.message === "string" ? a.message : "", actor });
    case "fs_restore":
      return vfs.restore(String(a.name), { actor });
    case "fs_branches":
      return vfs.listBranches({ actor });
    case "fs_delete_branch":
      vfs.deleteBranch(String(a.name), { actor });
      return { ok: true, deleted: String(a.name) };
    case "fs_snapshots":
      return vfs.listSnapshots({ actor });
    case "fs_diff":
      return vfs.diff(String(a.from), String(a.to), { actor });
    case "fs_merge":
      return vfs.merge(String(a.sourceBranch), String(a.targetBranch), {
        strategy: (a.strategy as "abort" | "ours" | "theirs" | undefined) ?? "abort",
        actor,
      });
    case "memory_remember":
      return mem.remember({
        tier: (a.tier as MemoryTier) ?? "semantic",
        key: String(a.key),
        content: String(a.content),
        tags: Array.isArray(a.tags) ? (a.tags as string[]) : undefined,
        source: typeof a.source === "string" ? a.source : undefined,
        confidence: typeof a.confidence === "number" ? a.confidence : undefined,
        branch,
        actor,
      });
    case "memory_recall":
      return mem.recall(String(a.query), {
        tier: a.tier as MemoryTier | undefined,
        limit: typeof a.limit === "number" ? a.limit : 8,
        includeSuperseded: a.includeSuperseded === true,
        branch,
        actor,
      });
    case "memory_start_session":
      return mem.startSession(String(a.sessionId), {
        fromBranch: typeof a.fromBranch === "string" ? a.fromBranch : undefined,
        actor,
      });
    case "memory_consolidate":
      return mem.consolidateSession(String(a.sessionBranch), {
        targetBranch: typeof a.targetBranch === "string" ? a.targetBranch : undefined,
        strategy: a.strategy as "abort" | "ours" | "theirs" | undefined,
        actor,
      });
    case "memory_checkpoint":
      return mem.checkpoint(String(a.name), {
        branch,
        message: typeof a.message === "string" ? a.message : undefined,
        actor,
      });
    case "memory_rollback":
      return mem.rollback(String(a.name), { actor });
    case "memory_list":
      return mem.list({
        tier: a.tier as MemoryTier | undefined,
        branch,
        actor,
      });
    case "memory_supersede":
      return mem.supersede(String(a.oldPath), {
        tier: (a.tier as MemoryTier) ?? "semantic",
        key: String(a.key),
        content: String(a.content),
        tags: Array.isArray(a.tags) ? (a.tags as string[]) : undefined,
        source: typeof a.source === "string" ? a.source : undefined,
        confidence: typeof a.confidence === "number" ? a.confidence : undefined,
        branch,
        actor,
      });
    case "fs_statfs":
      return vfs.statfs(branch, { actor });
    case "fs_audit":
      return vfs.auditLog({
        limit: typeof a.limit === "number" ? a.limit : 50,
        agent: typeof a.agent === "string" ? a.agent : undefined,
        branch: typeof a.branch === "string" ? a.branch : undefined,
        actor,
      });
    case "fs_gc":
      return vfs.gc({ gracePeriodMs: typeof a.gracePeriodMs === "number" ? a.gracePeriodMs : undefined, actor });
    default:
      // Listed in MCP_TOOLS but not wired up here: a server bug, not a caller mistake.
      throw new Error(`MCP tool '${name}' has no handler`);
  }
}

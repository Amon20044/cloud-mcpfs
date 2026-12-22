import {
  stripTrailingSlashes,
  dispatchMcpTool,
  LinuxVfsEngine,
  MCP_TOOLS,
  type ActorContext,
  type McpToolDef,
} from "@cloud-mcpfs/core";
import type { McpfsClient } from "./client.ts";

/**
 * Framework-Agnostic Tool-Calling Adapters for Cloud MCPFS.
 *
 * Zero framework lock-in, zero hardcoded tool names or paths:
 * works identically over EITHER a local `LinuxVfsEngine` OR a remote `McpfsClient`
 * and exports ready-to-register tool schemas + executors for:
 *  - OpenAI / DeepSeek / OpenCode / Groq / xAI (`toOpenAITools`)
 *  - Anthropic Claude SDK (`toAnthropicTools`)
 *  - Vercel AI SDK (`toVercelAITools`)
 *  - LangChain / LangGraph (`toLangChainTools`)
 *  - MCP Desktop/IDE Clients (`toMcpServerConfig`)
 */

export type ToolTarget = LinuxVfsEngine | McpfsClient;

export interface ToolAdapterOptions {
  /** Restrict exported tools to specific categories (default: all). */
  categories?: McpToolDef["category"][];
  /** Explicit tool allowlist (e.g. ["fs_cat", "fs_edit_lines", "fs_search"]). */
  include?: string[];
  /** Explicit tool denylist (e.g. ["fs_rm"]). */
  exclude?: string[];
  /** Shortcut: expose only read-only & search tools. */
  readOnly?: boolean;
  /** Optional prefix added to every exported tool name (e.g. "repo_"). */
  namePrefix?: string;
  /** Default branch pinned for every tool call (overridable by arguments unless locked). */
  branch?: string;
  /** Lock branch so the LLM cannot switch branches. */
  lockBranch?: boolean;
  /** Optional actor/RBAC context when targeting a local LinuxVfsEngine. */
  actor?: ActorContext;
}

export function selectMcpfsTools(opts?: ToolAdapterOptions): McpToolDef[] {
  const prefix = opts?.namePrefix ?? "";
  let list = [...MCP_TOOLS];
  if (opts?.readOnly) {
    list = list.filter((t) => t.category === "read" || t.category === "search" || t.name === "memory_recall" || t.name === "fs_statfs");
  }
  if (opts?.categories?.length) {
    const allowed = new Set(opts.categories);
    list = list.filter((t) => allowed.has(t.category));
  }
  if (opts?.include?.length) {
    const inc = new Set(opts.include);
    list = list.filter((t) => inc.has(t.name));
  }
  if (opts?.exclude?.length) {
    const exc = new Set(opts.exclude);
    list = list.filter((t) => !exc.has(t.name));
  }
  if (!prefix) return list;
  return list.map((t) => ({ ...t, name: `${prefix}${t.name}` }));
}

function isLocalEngine(target: ToolTarget): target is LinuxVfsEngine {
  return typeof (target as McpfsClient).mcpCall !== "function";
}

/** Universal tool executor that works seamlessly against either local `LinuxVfsEngine` or remote `McpfsClient`. */
export function createToolExecutor(target: ToolTarget, opts?: ToolAdapterOptions) {
  const prefix = opts?.namePrefix ?? "";
  const allowedNames = new Set(selectMcpfsTools(opts).map((t) => t.name));

  return async (toolName: string, rawArgs: Record<string, unknown> | string = {}): Promise<unknown> => {
    if (!allowedNames.has(toolName)) {
      throw new Error(`Tool '${toolName}' is not enabled in this MCPFS adapter configuration`);
    }
    const canonicalName = prefix && toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
    const args: Record<string, unknown> =
      typeof rawArgs === "string" ? (JSON.parse(rawArgs || "{}") as Record<string, unknown>) : { ...rawArgs };

    if (opts?.branch && (opts.lockBranch || !args.branch)) {
      args.branch = opts.branch;
    }

    if (isLocalEngine(target)) {
      return dispatchMcpTool(target, canonicalName, args, opts?.actor);
    }
    return target.mcpCall(canonicalName, args);
  };
}

/* ==================== 1. OpenAI / DeepSeek / OpenCode / Groq ==================== */

export interface OpenAIFunctionTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export function toOpenAITools(target: ToolTarget, opts?: ToolAdapterOptions) {
  const defs = selectMcpfsTools(opts);
  const execute = createToolExecutor(target, opts);
  const tools: OpenAIFunctionTool[] = defs.map((d) => ({
    type: "function",
    function: {
      name: d.name,
      description: d.description,
      parameters: d.inputSchema,
    },
  }));

  return {
    tools,
    execute,
    /** Execute an OpenAI `tool_call` object and return the ready-to-append `role: "tool"` message. */
    async handleToolCall(call: { id: string; function: { name: string; arguments: string } }) {
      try {
        const result = await execute(call.function.name, call.function.arguments);
        return {
          role: "tool" as const,
          tool_call_id: call.id,
          content: typeof result === "string" ? result : JSON.stringify(result),
        };
      } catch (err) {
        return {
          role: "tool" as const,
          tool_call_id: call.id,
          content: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
        };
      }
    },
  };
}

/* ==================== 2. Anthropic Claude SDK ==================== */

export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export function toAnthropicTools(target: ToolTarget, opts?: ToolAdapterOptions) {
  const defs = selectMcpfsTools(opts);
  const execute = createToolExecutor(target, opts);
  const tools: AnthropicTool[] = defs.map((d) => ({
    name: d.name,
    description: d.description,
    input_schema: d.inputSchema,
  }));

  return {
    tools,
    execute,
    /** Execute an Anthropic `tool_use` block and return the ready-to-send `tool_result` block. */
    async handleToolUse(block: { id: string; name: string; input: Record<string, unknown> }) {
      try {
        const result = await execute(block.name, block.input);
        return {
          type: "tool_result" as const,
          tool_use_id: block.id,
          content: typeof result === "string" ? result : JSON.stringify(result),
        };
      } catch (err) {
        return {
          type: "tool_result" as const,
          tool_use_id: block.id,
          is_error: true,
          content: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

/* ==================== 3. Vercel AI SDK ==================== */

export interface VercelAITool {
  description: string;
  inputSchema: Record<string, unknown>;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export function toVercelAITools(target: ToolTarget, opts?: ToolAdapterOptions): Record<string, VercelAITool> {
  const defs = selectMcpfsTools(opts);
  const execute = createToolExecutor(target, opts);
  const out: Record<string, VercelAITool> = {};
  for (const d of defs) {
    out[d.name] = {
      description: d.description,
      inputSchema: d.inputSchema,
      parameters: d.inputSchema,
      execute: (args) => execute(d.name, args),
    };
  }
  return out;
}

/* ==================== 4. LangChain / LangGraph ==================== */

export interface LangChainToolSpec {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  func: (input: Record<string, unknown>) => Promise<string>;
}

export function toLangChainTools(target: ToolTarget, opts?: ToolAdapterOptions): LangChainToolSpec[] {
  const defs = selectMcpfsTools(opts);
  const execute = createToolExecutor(target, opts);
  return defs.map((d) => ({
    name: d.name,
    description: d.description,
    schema: d.inputSchema,
    func: async (input) => {
      const res = await execute(d.name, input);
      return typeof res === "string" ? res : JSON.stringify(res);
    },
  }));
}

/* ==================== 5. Universal MCP Client Config Generator ==================== */

export function toMcpServerConfig(opts: {
  baseUrl: string;
  workspace: string;
  apiKey?: string;
  agent?: string;
  serverName?: string;
}) {
  const url = `${stripTrailingSlashes(opts.baseUrl)}/mcp?workspace=${encodeURIComponent(opts.workspace)}`;
  const headers: Record<string, string> = {};
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
  if (opts.agent) headers["x-mcpfs-agent"] = opts.agent;
  return {
    mcpServers: {
      [opts.serverName ?? "mcpfs"]: {
        type: "streamable-http",
        url,
        headers,
      },
    },
  };
}

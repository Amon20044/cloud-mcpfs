/**
 * Argument checking for MCP tool calls (ISS-29).
 *
 * Every tool in `MCP_TOOLS` declares a JSON Schema for its arguments, but the
 * dispatcher used to read them with `typeof` guards and `String()`/`Number()`
 * casts. A wrong type was either ignored (`limit: "5"` fell back to the
 * default) or coerced (`path: 5` wrote `/5`), and a fractional `limit` reached
 * SQLite as a `LIMIT 2.5` and failed with "datatype mismatch".
 *
 * `checkToolArgs` checks a call against the tool's own schema before anything
 * runs, so the schema clients see in `tools/list` is the contract the server
 * enforces. It covers the JSON Schema keywords the tool schemas use: `type`
 * (including `integer`), `required`, `properties`, `items`, `enum`, `minimum`
 * and `maximum`. Properties a schema does not list are allowed, so adapters can
 * keep adding `branch` to every call.
 */

export interface ToolArgIssue {
  /** JSON-pointer-like location, e.g. `arguments.files[0].path`. */
  path: string;
  message: string;
}

/** Thrown when a tool call names an unknown tool or its arguments break the tool's schema. MCP answers it with -32602. */
export class McpInvalidParamsError extends Error {
  readonly issues: ToolArgIssue[];

  constructor(message: string, issues: ToolArgIssue[] = []) {
    super(message);
    this.name = "McpInvalidParamsError";
    this.issues = issues;
  }

  toJSON(): { error: string; issues: ToolArgIssue[] } {
    return { error: this.message, issues: this.issues };
  }
}

/**
 * The call named no tool, or one this server does not have. Unlike bad arguments, this stays a
 * JSON-RPC protocol error (-32602): there is no tool to report a result for.
 */
export class McpUnknownToolError extends McpInvalidParamsError {
  constructor(message: string) {
    super(message);
    this.name = "McpUnknownToolError";
  }
}

export interface ArgSchema {
  type?: string | string[];
  properties?: Record<string, ArgSchema>;
  required?: string[];
  items?: ArgSchema;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
}

/** How a wrong value is named in an error: numbers by value (`2.5`), everything else by kind (`string`). */
function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "a non-finite number";
  if (typeof value === "object") return "an object";
  return `a ${typeof value}`;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

/** Check `value` against `schema`, appending every problem found to `issues`. */
export function collectArgIssues(schema: ArgSchema, value: unknown, path: string, issues: ToolArgIssue[]): void {
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      const want = types.join(" or ");
      issues.push({ path, message: `must be ${/^[aeiou]/.test(want) ? "an" : "a"} ${want}, got ${describe(value)}` });
      return;
    }
  }

  if (schema.enum && !schema.enum.includes(value)) {
    issues.push({ path, message: `must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}` });
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push({ path, message: `must be >= ${schema.minimum}, got ${value}` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push({ path, message: `must be <= ${schema.maximum}, got ${value}` });
    }
  }

  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => collectArgIssues(schema.items!, item, `${path}[${i}]`, issues));
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (obj[key] === undefined) issues.push({ path: `${path}.${key}`, message: "is required" });
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      // `undefined` means "not given"; JSON never carries it, but SDK callers can.
      if (obj[key] !== undefined) collectArgIssues(sub, obj[key], `${path}.${key}`, issues);
    }
  }
}

/**
 * Check one tool call's arguments against the tool's input schema.
 * Throws `McpInvalidParamsError` listing every problem; returns the arguments, typed as a record, when they pass.
 */
export function checkToolArgs(toolName: string, schema: ArgSchema, args: unknown): Record<string, unknown> {
  const issues: ToolArgIssue[] = [];
  collectArgIssues({ ...schema, type: "object" }, args, "arguments", issues);
  if (issues.length > 0) {
    const summary = issues.map((i) => `${i.path} ${i.message}`).join("; ");
    throw new McpInvalidParamsError(`Invalid arguments for tool '${toolName}': ${summary}`, issues);
  }
  return args as Record<string, unknown>;
}

/**
 * Turn a caller-supplied row limit into a whole number in `[1, max]`.
 * Engine methods that bind a limit into SQL use it, so a fractional, NaN or
 * infinite value from an SDK caller never reaches SQLite.
 */
export function clampLimit(value: number | undefined, fallback: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.max(1, Math.min(n, max));
}

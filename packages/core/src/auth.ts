import { normalizePath } from "./path.ts";
import { PosixError, type ActorContext } from "./posix.ts";

export type RequiredScope = "read" | "write" | "admin";

export const DEFAULT_ACTOR: ActorContext = {
  agent: "anonymous",
  uid: 0,
  gid: 0,
  scopes: ["read", "write", "admin"],
};

/**
 * Enforce per-agent RBAC permissions (scope, branch allowlist, and path-prefix jail).
 * Raises a real POSIX `EACCES` error on unauthorized operations.
 */
export function assertAccess(
  actor: ActorContext,
  scope: RequiredScope,
  opts?: { path?: string; branch?: string; syscall?: string },
): void {
  const scopes = actor.scopes ?? ["read", "write", "admin"];
  const allowed =
    scopes.includes("admin") ||
    scopes.includes(scope) ||
    (scope === "read" && scopes.includes("write"));

  if (!allowed) {
    throw new PosixError("EACCES", `agent '${actor.agent}' lacks '${scope}' permission`, {
      path: opts?.path,
      syscall: opts?.syscall,
    });
  }

  if (opts?.branch) {
    if (!branchAllowed(actor, opts.branch)) {
      throw new PosixError(
        "EACCES",
        `agent '${actor.agent}' is not permitted on branch '${opts.branch}'`,
        { path: opts.path, syscall: opts.syscall },
      );
    }
  }

  if (opts?.path) {
    const norm = normalizePath(opts.path);
    if (!pathAllowed(actor, norm)) {
      throw new PosixError(
        "EACCES",
        `agent '${actor.agent}' is not permitted to access path`,
        { path: norm, syscall: opts.syscall },
      );
    }
  }
}

/** Whether the actor may see this branch: true unless it has a branch allowlist without it. */
export function branchAllowed(actor: ActorContext, branch: string): boolean {
  const allow = actor.allowedBranches;
  return !allow || allow.length === 0 || allow.includes(branch);
}

/** Whether the actor may see this path: true unless it is jailed to prefixes that don't hold it. */
export function pathAllowed(actor: ActorContext, path: string): boolean {
  const allow = actor.allowedPrefixes;
  if (!allow || allow.length === 0) return true;
  const norm = normalizePath(path);
  return allow.some((rawPrefix) => {
    const p = normalizePath(rawPrefix);
    return p === "/" || norm === p || norm.startsWith(`${p}/`);
  });
}

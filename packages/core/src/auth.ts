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

  if (opts?.branch && actor.allowedBranches && actor.allowedBranches.length > 0) {
    if (!actor.allowedBranches.includes(opts.branch)) {
      throw new PosixError(
        "EACCES",
        `agent '${actor.agent}' is not permitted on branch '${opts.branch}'`,
        { path: opts.path, syscall: opts.syscall },
      );
    }
  }

  if (opts?.path && actor.allowedPrefixes && actor.allowedPrefixes.length > 0) {
    const norm = normalizePath(opts.path);
    const ok = actor.allowedPrefixes.some((rawPrefix) => {
      const p = normalizePath(rawPrefix);
      return p === "/" || norm === p || norm.startsWith(`${p}/`);
    });
    if (!ok) {
      throw new PosixError(
        "EACCES",
        `agent '${actor.agent}' is not permitted to access path`,
        { path: norm, syscall: opts.syscall },
      );
    }
  }
}

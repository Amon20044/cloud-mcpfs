import { NAME_MAX, PATH_MAX, PosixError } from "./posix.ts";

const UTF8_ENC = new TextEncoder();

/** Trim only the final slash run. Preserve interior separators and URL schemes. */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

/**
 * Pure Linux POSIX path utilities: normalization, validation, relative resolution, and globbing.
 */
export function normalizePath(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new PosixError("EINVAL", "path must be a non-empty string", { path: raw });
  }
  if (raw.includes("\0")) {
    throw new PosixError("EINVAL", "path contains null byte", { path: raw });
  }
  if (raw.length > PATH_MAX) {
    throw new PosixError("ENAMETOOLONG", `path exceeds ${PATH_MAX} bytes`, { path: raw.slice(0, 64) });
  }

  const parts = raw.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      stack.pop();
      continue;
    }
    if (UTF8_ENC.encode(part).byteLength > NAME_MAX) {
      throw new PosixError("ENAMETOOLONG", `filename exceeds ${NAME_MAX} bytes`, { path: raw });
    }
    stack.push(part);
  }
  return "/" + stack.join("/");
}

export function splitPath(raw: string): string[] {
  const norm = normalizePath(raw);
  return norm === "/" ? [] : norm.slice(1).split("/");
}

export function dirname(raw: string): string {
  const parts = splitPath(raw);
  if (parts.length <= 1) return "/";
  return "/" + parts.slice(0, -1).join("/");
}

export function basename(raw: string): string {
  const parts = splitPath(raw);
  return parts[parts.length - 1] ?? "/";
}

export function joinPath(base: string, ...segments: string[]): string {
  const joined = [base, ...segments].join("/");
  return normalizePath(joined);
}

/** Resolve a symlink target relative to the directory holding the link. */
export function resolveSymlinkTarget(linkDir: string, target: string): string {
  if (target.startsWith("/")) return normalizePath(target);
  return joinPath(linkDir, target);
}

/** Compile a POSIX/gitignore-style glob (`*`, `**`, `?`, `[abc]`, `{a,b}`) into a RegExp. */
export function globToRegExp(pattern: string): RegExp {
  const clean = pattern.startsWith("/") ? pattern : `**/${pattern}`;
  let out = "^";
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i]!;
    if (ch === "*" && clean[i + 1] === "*") {
      if (clean[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 3;
      } else {
        out += ".*";
        i += 2;
      }
      continue;
    }
    if (ch === "*") {
      out += "[^/]*";
      i++;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i++;
      continue;
    }
    if (ch === "{") {
      const end = clean.indexOf("}", i);
      if (end > i) {
        const alts = clean
          .slice(i + 1, end)
          .split(",")
          .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        out += `(?:${alts.join("|")})`;
        i = end + 1;
        continue;
      }
    }
    if (ch === "[") {
      const end = clean.indexOf("]", i);
      if (end > i) {
        out += clean.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    i++;
  }
  out += "$";
  return new RegExp(out);
}

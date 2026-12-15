import { PosixError } from "./posix.ts";

/** What applying a unified diff to some text produced. */
export interface AppliedPatch {
  hunksApplied: number;
  added: number;
  removed: number;
  content: string;
}

interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  body: string[];
}

/**
 * Apply a standard unified diff (`@@ -a,b +c,d @@` hunks) to `original`, with no I/O.
 *
 * Every context and removed line must match the text exactly, so a patch made against other
 * content fails with EAGAIN instead of landing in the wrong place. A diff with no hunks fails
 * with EINVAL. `path` is only used in error messages.
 *
 * Pure so that `previewPatch` and `applyPatch` share one implementation, and so that
 * `applyPatch` can run it inside the engine's single read-modify-write path on the exact bytes
 * it is about to replace.
 */
export function applyUnifiedDiff(original: string, unifiedDiff: string, path: string): AppliedPatch {
  const origLines = original === "" ? [] : original.split("\n");
  const hunks = parseHunks(unifiedDiff);
  if (hunks.length === 0) {
    throw new PosixError("EINVAL", "unified diff contains no valid @@ hunks", { path, syscall: "applyPatch" });
  }

  const out: string[] = [];
  let origCursor = 0; // 0-indexed into origLines
  let added = 0;
  let removed = 0;

  for (const hunk of hunks) {
    const targetIdx = Math.max(0, hunk.oldStart - 1);
    if (targetIdx < origCursor || targetIdx > origLines.length) {
      throw new PosixError("EAGAIN", `patch hunk at line ${hunk.oldStart} out of bounds`, { path, syscall: "applyPatch" });
    }
    while (origCursor < targetIdx) out.push(origLines[origCursor++]!);
    for (const hLine of hunk.body) {
      const tag = hLine[0];
      const body = hLine.slice(1);
      if (tag === "+") {
        out.push(body);
        added++;
        continue;
      }
      if (origCursor >= origLines.length || origLines[origCursor] !== body) {
        const what = tag === " " ? "context" : "delete";
        throw new PosixError(
          "EAGAIN",
          `patch ${what} mismatch at line ${origCursor + 1}: expected '${body}', found '${origLines[origCursor] ?? "<EOF>"}'`,
          { path, syscall: "applyPatch" },
        );
      }
      if (tag === " ") out.push(origLines[origCursor]!);
      else removed++;
      origCursor++;
    }
  }
  while (origCursor < origLines.length) out.push(origLines[origCursor++]!);

  return { hunksApplied: hunks.length, added, removed, content: out.join("\n") };
}

function parseHunks(unifiedDiff: string): Hunk[] {
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  for (const line of unifiedDiff.replace(/\r\n/g, "\n").split("\n")) {
    const hdr = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
    if (hdr) {
      if (current) hunks.push(current);
      current = {
        oldStart: Number(hdr[1]),
        oldCount: hdr[2] !== undefined ? Number(hdr[2]) : 1,
        newStart: Number(hdr[3]),
        newCount: hdr[4] !== undefined ? Number(hdr[4]) : 1,
        body: [],
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("\\ No newline")) continue;
    if (line.startsWith(" ") || line.startsWith("+") || line.startsWith("-")) current.body.push(line);
  }
  if (current) hunks.push(current);
  return hunks;
}

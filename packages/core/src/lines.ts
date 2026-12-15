import { PosixError } from "./posix.ts";

/**
 * One line model for every line-based tool (cat, head, tail, wc, grep and the line editors).
 *
 * A newline ends a line; it does not start a new one. So `"a\nb\n"` and `"a\nb"` both hold the
 * two lines `a` and `b`, the first with a final newline and the second without. Splitting on
 * `"\n"` alone gives a phantom empty third line for the first text, which is how `wc` came to
 * count 4 lines in `"1\n2\n3\n"` and `tail -n 2` returned only `"3"`.
 */
export interface SplitLines {
  lines: string[];
  /** Whether the text ends with a newline after its last line. */
  finalNewline: boolean;
}

export function splitLines(text: string): SplitLines {
  if (text === "") return { lines: [], finalNewline: false };
  const finalNewline = text.endsWith("\n");
  const lines = (finalNewline ? text.slice(0, -1) : text).split("\n");
  return { lines, finalNewline };
}

/** Inverse of {@link splitLines}: an empty list is the empty text, whatever `finalNewline` says. */
export function joinLines(lines: readonly string[], finalNewline: boolean): string {
  if (lines.length === 0) return "";
  return lines.join("\n") + (finalNewline ? "\n" : "");
}

/** Number of lines in `text`, counted the way {@link splitLines} splits it. */
export function countLines(text: string): number {
  if (text === "") return 0;
  let n = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) n++;
  return text.endsWith("\n") ? n : n + 1;
}

/** Number of newline characters, which is what POSIX `wc -l` reports. */
export function countNewlines(text: string): number {
  let n = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

/**
 * How a 1-indexed, inclusive line range may relate to the file:
 * - `"lines"`: names at least one existing line. Used to read lines out (copy, move) or delete them.
 * - `"gap"`: may also be empty (`endLine = startLine - 1`) and may start just past the last line,
 *   so replacing it inserts. Used by `editLines`.
 */
export type LineRangeMode = "lines" | "gap";

/** A checked range: lines `start..end` (1-indexed, inclusive), `count` of them, which may be 0 in "gap" mode. */
export interface LineRange {
  start: number;
  end: number;
  count: number;
}

/**
 * The one range check for every line editor, so copy, move, delete and edit agree on which
 * ranges exist. Fractions round down and an `endLine` past the end stops at the last line, as
 * before; anything else that names no line (or no gap, in "gap" mode) fails with EINVAL instead
 * of silently doing nothing or writing an empty result.
 */
export function resolveLineRange(
  totalLines: number,
  startLine: number,
  endLine: number,
  mode: LineRangeMode,
  where: { path: string; syscall: string },
): LineRange {
  const fail = (): never => {
    throw new PosixError(
      "EINVAL",
      `invalid line range ${startLine}..${endLine} (file has ${totalLines} line${totalLines === 1 ? "" : "s"})`,
      where,
    );
  };
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) fail();
  const start = Math.max(1, Math.floor(startLine));
  const end = Math.min(totalLines, Math.floor(endLine));
  const ok = mode === "lines" ? start <= totalLines && end >= start : start <= totalLines + 1 && end >= start - 1;
  if (!ok) fail();
  return { start, end, count: Math.max(0, end - start + 1) };
}

/**
 * Where to insert after line `afterLine` (0 = before the first line), as a 0-indexed position.
 * Past the end means at the end, as before; a value that is not a number fails with EINVAL.
 */
export function resolveInsertPoint(totalLines: number, afterLine: number, where: { path: string; syscall: string }): number {
  if (!Number.isFinite(afterLine)) {
    throw new PosixError("EINVAL", `invalid line number ${afterLine}`, where);
  }
  return Math.max(0, Math.min(totalLines, Math.floor(afterLine)));
}

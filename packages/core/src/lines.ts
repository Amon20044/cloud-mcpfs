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

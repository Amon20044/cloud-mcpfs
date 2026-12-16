/**
 * Shared helpers for the examples: an in-memory drive, a small seeded project,
 * and console output that reads well in a terminal and in CI logs.
 */
import { createSelfHostedMcpfs, type SelfHostedMcpfsOptions } from "@cloud-mcpfs/sdk/node";

export type Drive = ReturnType<typeof createSelfHostedMcpfs>;

/** Open a throwaway drive: SQLite in memory, blobs in memory, full-text search on. */
export function openDrive(opts: SelfHostedMcpfsOptions = {}): Drive {
  return createSelfHostedMcpfs({
    workspaceId: "examples",
    sqlitePath: ":memory:",
    enableFts: true,
    // Read nothing from the caller's environment unless the example opts in.
    env: {},
    ...opts,
  });
}

/** A tiny TypeScript project that several examples edit, search and review. */
export const SAMPLE_PROJECT: Record<string, string> = {
  "/repo/README.md": "# Billing service\n\nComputes invoice totals with tax.\n",
  "/repo/src/total.ts": [
    "export function subtotal(items: { price: number; qty: number }[]): number {",
    "  return items.reduce((sum, i) => sum + i.price * i.qty, 0);",
    "}",
    "",
    "export function total(items: { price: number; qty: number }[], taxRate: number): number {",
    "  // TODO: round to cents",
    "  return subtotal(items) * (1 + taxRate);",
    "}",
    "",
  ].join("\n"),
  "/repo/src/total.test.ts": [
    'import { total } from "./total.ts";',
    "console.assert(total([{ price: 10, qty: 2 }], 0.1) === 22);",
    "",
  ].join("\n"),
  "/repo/docs/tax.md": "Tax is applied after discounts. Round invoice totals to whole cents.\n",
  "/repo/docs/onboarding.md": "New engineers start with the billing service README.\n",
};

export async function seedProject(drive: Drive, branch?: string): Promise<void> {
  await drive.vfs.batchWrite(
    Object.entries(SAMPLE_PROJECT).map(([path, content]) => ({ path, content })),
    { branch, createParents: true },
  );
}

/* ---------- output ---------- */

const color = (code: number) => (s: string) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
export const bold = color(1);
export const dim = color(2);
export const green = color(32);
export const cyan = color(36);
export const yellow = color(33);

export function title(text: string): void {
  console.log(`\n${bold(text)}\n${dim("─".repeat(Math.min(text.length, 72)))}`);
}

export function step(text: string): void {
  console.log(`\n${cyan("›")} ${text}`);
}

export function show(label: string, value: unknown): void {
  const body = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const indented = body.trimEnd().split("\n").map((l) => `    ${l}`).join("\n");
  console.log(`  ${dim(label)}\n${indented}`);
}

export function note(text: string): void {
  console.log(`  ${yellow("note")} ${text}`);
}

/** Fail loudly so `pnpm all` and CI catch an example that stops doing what it shows. */
export function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`example check failed: ${message}`);
}

/** Print what a branch changed, file by file, as compact unified diffs. */
export async function showBranchDiff(drive: Drive, base: string, branch: string): Promise<number> {
  const changes = await drive.vfs.diff(base, branch);
  for (const change of changes) {
    if (change.kind !== "modified") {
      console.log(`    ${change.kind === "added" ? green("added") : yellow(change.kind)}  ${change.path}`);
      continue;
    }
    const d = await drive.vfs.diffFiles(change.path, change.path, { branchA: base, branchB: branch });
    console.log(`    ${cyan("modified")}  ${change.path}  ${dim(`+${d.added} -${d.removed}`)}`);
    for (const line of d.lines) {
      if (line.type === "add") console.log(`      ${green(`+ ${line.text}`)}`);
      if (line.type === "remove") console.log(`      ${yellow(`- ${line.text}`)}`);
    }
  }
  return changes.length;
}

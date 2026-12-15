/**
 * 15 · Vercel AI SDK streaming code review
 *
 * `streamText` with a read-only tool set: the reviewer can open, grep and
 * search the repo but has no write tools at all, so a confused or prompt-
 * injected model still can't change a file. Text and tool calls stream as
 * they happen.
 *
 *   pnpm start 15-vercel-ai-sdk-streaming.ts
 */
import { isStepCount, streamText } from "ai";
import { aiSdkModel, mcpfsToolSet } from "./_shared/ai-sdk.ts";
import { dim, expect, openDrive, seedProject, show, step, title } from "./_shared/drive.ts";
import { describeMode, type ScriptedTurn } from "./_shared/script.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);
const before = fs.statfs();

title("15 · Vercel AI SDK streaming code review");

const script: ScriptedTurn[] = [
  { say: "I'll start with the open TODOs. ", calls: [{ name: "fs_search_occurrences", args: { pattern: "TODO", path: "/repo", contextLines: 1 } }] },
  { calls: [{ name: "fs_cat", args: { path: "/repo/src/total.ts", numberLines: true } }, { name: "fs_cat", args: { path: "/repo/docs/tax.md" } }] },
  {
    say: [
      "Review of src/total.ts:",
      "1. Line 6 leaves rounding as a TODO, but docs/tax.md says totals are rounded to whole cents.",
      "2. total() multiplies floats, so 0.1 tax on 10.05 gives 11.055000000000001.",
      "3. The test in total.test.ts only covers a case that happens to be exact.",
      "Suggested fix: return Math.round(subtotal(items) * (1 + taxRate) * 100) / 100, and add a test with 10.05.",
    ].join("\n"),
  },
];

const { model, live } = aiSdkModel(script);
show("model", describeMode(live));

const tools = mcpfsToolSet(fs, { readOnly: true, actor: { agent: "reviewer", scopes: ["read"] } });
show("tools the reviewer gets", `${Object.keys(tools).length} read-only tools, none of them write`);

step("Stream the review");
const result = streamText({
  model,
  tools,
  stopWhen: isStepCount(6),
  system: "You review code in a repo mounted at /repo. Cite file paths and line numbers.",
  prompt: "Review src/total.ts against the docs and list concrete problems.",
});

process.stdout.write("    ");
for await (const part of result.fullStream) {
  if (part.type === "text-delta") process.stdout.write(part.text.replaceAll("\n", "\n    "));
  if (part.type === "tool-call") process.stdout.write(dim(`\n    [tool ${part.toolName}]\n    `));
}
console.log();

const text = await result.text;
const writeTools = ["fs_write", "fs_edit", "fs_edit_lines", "fs_apply_patch", "fs_rm", "fs_mv", "fs_merge", "memory_remember"];
expect(!writeTools.some((name) => name in tools), "no write tools exposed");
expect(fs.statfs().files === before.files && fs.statfs().headSeq === before.headSeq, "review changed nothing");
if (!live) expect(text.includes("whole cents"), "the review cites the docs");
drive.close();

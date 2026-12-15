/**
 * 14 · Vercel AI SDK agent
 *
 * `generateText` with MCPFS tools. The agent works on its own branch (the
 * branch is locked, so the model can't write to main), reads the docs, fixes
 * the code, and you review the diff before merging.
 *
 *   pnpm start 14-vercel-ai-sdk-agent.ts
 *   OPENAI_API_KEY=… OPENAI_MODEL=… pnpm start 14-vercel-ai-sdk-agent.ts      # real model
 */
import { generateText, isStepCount } from "ai";
import { aiSdkModel, mcpfsToolSet } from "./_shared/ai-sdk.ts";
import { expect, openDrive, seedProject, show, showBranchDiff, step, title } from "./_shared/drive.ts";
import { describeMode, type ScriptedTurn } from "./_shared/script.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);
fs.fork("main", "agent/rounding");

title("14 · Vercel AI SDK agent");

// The calls a model makes for this task. A real model is used instead when keys are set.
const script: ScriptedTurn[] = [
  { say: "Let me find what the docs say about rounding.", calls: [{ name: "fs_search", args: { query: "round invoice totals", pathPrefix: "/repo" } }] },
  { calls: [{ name: "fs_cat", args: { path: "/repo/docs/tax.md" } }, { name: "fs_cat", args: { path: "/repo/src/total.ts", numberLines: true } }] },
  {
    calls: [
      {
        name: "fs_edit",
        args: {
          path: "/repo/src/total.ts",
          oldString: "  // TODO: round to cents\n  return subtotal(items) * (1 + taxRate);",
          newString: "  return Math.round(subtotal(items) * (1 + taxRate) * 100) / 100;",
        },
      },
    ],
  },
  { say: "total() now rounds to whole cents, as docs/tax.md asks. The change is on agent/rounding." },
];

const { model, live } = aiSdkModel(script);
show("model", describeMode(live));

step("Run the agent on its own branch");
const result = await generateText({
  model,
  // Only the tools this job needs, all pinned to the agent's branch.
  tools: mcpfsToolSet(fs, {
    include: ["fs_search", "fs_cat", "fs_grep", "fs_edit", "fs_edit_lines"],
    branch: "agent/rounding",
    lockBranch: true,
    actor: { agent: "ai-sdk-agent", scopes: ["read", "write"], allowedPrefixes: ["/repo"] },
  }),
  stopWhen: isStepCount(8),
  system: "You edit a TypeScript repo mounted at /repo. Read before you edit. Keep changes minimal.",
  prompt: "Make total() follow the rounding rule in the docs.",
});

for (const s of result.steps) {
  for (const call of s.toolCalls) console.log(`    tool  ${call.toolName} ${JSON.stringify(call.input).slice(0, 90)}`);
}
show("agent says", result.text);

step("Review the agent's branch before it touches main");
await showBranchDiff(drive, "main", "agent/rounding");
show("main is untouched", (await fs.readText("/repo/src/total.ts")).includes("TODO"));

step("Merge once you're happy");
const merge = await fs.merge("agent/rounding", "main");
show("merge", { ok: merge.ok, applied: merge.applied });

if (!live) {
  expect((await fs.readText("/repo/src/total.ts")).includes("Math.round"), "the fix reached main");
  expect(result.steps.length === 4, "four model steps");
}
drive.close();

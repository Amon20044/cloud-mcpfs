/**
 * 16 · LangChain tools
 *
 * MCPFS tools as LangChain `StructuredTool`s, bound to a chat model with
 * `bindTools`, and a plain tool-calling loop you can read in one screen.
 * The agent writes a runbook and links it from the onboarding doc.
 *
 *   pnpm start 16-langchain-tools.ts
 *   ANTHROPIC_API_KEY=… ANTHROPIC_MODEL=… pnpm start 16-langchain-tools.ts      # real model
 */
import { HumanMessage, SystemMessage, type AIMessage, type BaseMessage } from "@langchain/core/messages";
import { langChainModel, mcpfsLangChainTools } from "./_shared/langchain.ts";
import { expect, openDrive, seedProject, show, step, title } from "./_shared/drive.ts";
import { describeMode, type ScriptedTurn } from "./_shared/script.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);

title("16 · LangChain tools");

const runbook = [
  "# Runbook: rounding complaints",
  "",
  "1. Find the invoice and recompute it with total() from src/total.ts.",
  "2. Totals are rounded to whole cents (see docs/tax.md).",
  "3. If the stored total differs, open a ticket for billing.",
  "",
].join("\n");

const script: ScriptedTurn[] = [
  { calls: [{ name: "fs_ls", args: { path: "/repo/docs" } }] },
  { calls: [{ name: "fs_cat", args: { path: "/repo/docs/onboarding.md" } }] },
  {
    calls: [
      { name: "fs_write", args: { path: "/repo/docs/runbook-rounding.md", content: runbook } },
      { name: "fs_append", args: { path: "/repo/docs/onboarding.md", content: "When a customer reports a wrong total, follow docs/runbook-rounding.md.\n" } },
    ],
  },
  { say: "I wrote docs/runbook-rounding.md and linked it from onboarding.md." },
];

const { model, live } = langChainModel(script);
show("model", describeMode(live));

const tools = mcpfsLangChainTools(fs, {
  include: ["fs_ls", "fs_cat", "fs_search", "fs_write", "fs_append"],
  actor: { agent: "langchain-docs", scopes: ["read", "write"], allowedPrefixes: ["/repo/docs"] },
});
const byName = new Map(tools.map((t) => [t.name, t]));
const llm = model.bindTools!(tools);

step("Tool-calling loop");
const messages: BaseMessage[] = [
  new SystemMessage("You maintain the docs folder at /repo/docs. Look before you write."),
  new HumanMessage("Write a short runbook for customers who report a wrong invoice total, and link it from onboarding."),
];

for (let turn = 0; turn < 8; turn++) {
  const reply = (await llm.invoke(messages)) as AIMessage;
  messages.push(reply);
  if (!reply.tool_calls?.length) break;
  for (const call of reply.tool_calls) {
    console.log(`    tool  ${call.name} ${JSON.stringify(call.args).slice(0, 80)}`);
    // Invoking a tool with the whole tool call returns a ready-made ToolMessage.
    messages.push(await byName.get(call.name)!.invoke(call));
  }
}
show("agent says", String(messages.at(-1)!.content));

step("Result");
const names = fs.readdir("/repo/docs").map((e) => e.name);
show("docs", names.join("  "));
show("onboarding.md", await fs.readText("/repo/docs/onboarding.md"));

if (!live) expect(names.includes("runbook-rounding.md"), "runbook written");
drive.close();

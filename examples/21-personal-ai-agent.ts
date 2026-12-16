/**
 * 21 · Personal AI agent
 *
 * A personal assistant whose whole state is one drive on disk: a todo list,
 * a journal and long-term memory. Each chat runs on its own session branch,
 * so nothing half-finished leaks into the main copy; when the chat ends, the
 * session is checkpointed and merged. The second chat reopens the drive from disk
 * and still knows what the first one learned.
 *
 *   pnpm start 21-personal-ai-agent.ts
 *   PERSONAL_AGENT_DIR=~/.my-agent pnpm start 21-personal-ai-agent.ts   # keep the drive between runs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText, isStepCount } from "ai";
import { createSelfHostedMcpfs } from "@cloud-mcpfs/sdk/node";
import { aiSdkModel, mcpfsToolSet } from "./_shared/ai-sdk.ts";
import { expect, show, step, title } from "./_shared/drive.ts";
import { describeMode, type ScriptedTurn } from "./_shared/script.ts";

const keep = process.env.PERSONAL_AGENT_DIR;
const dir = keep ?? mkdtempSync(join(tmpdir(), "personal-agent-"));
const open = () =>
  createSelfHostedMcpfs({ workspaceId: "me", sqlitePath: join(dir, "agent.db"), blobsDir: join(dir, "blobs"), enableFts: true, env: {} });

const SYSTEM = [
  "You are a personal assistant. The user's files:",
  "- /me/todo.md: open tasks as '- [ ] task (due)'.",
  "- /me/journal/<date>.md: one short entry per chat.",
  "Save lasting facts about the user with memory_remember; check memory_recall before answering.",
].join("\n");

/** One chat: fork a session branch, let the model work there, then consolidate into main. */
async function chat(day: string, message: string, script: ScriptedTurn[]): Promise<string> {
  const drive = open();
  const session = drive.memory.startSession(`chat-${day}`);
  const { model } = aiSdkModel(script);
  const result = await generateText({
    model,
    system: `${SYSTEM}\nToday is ${day}.`,
    prompt: message,
    stopWhen: isStepCount(8),
    tools: mcpfsToolSet(drive.vfs, {
      include: ["fs_cat", "fs_append", "fs_write", "fs_edit", "memory_remember", "memory_recall"],
      branch: session.branch,
      lockBranch: true,
    }),
  });
  for (const s of result.steps) for (const c of s.toolCalls) console.log(`    tool  ${c.toolName} ${JSON.stringify(c.input).slice(0, 70)}`);
  const { merge } = await drive.memory.consolidateSession(session.branch);
  show("assistant", result.text);
  show("consolidated", `${merge.applied} files merged into main`);
  drive.close();
  return result.text;
}

title("21 · Personal AI agent");
show("drive", dir);
show("model", describeMode(aiSdkModel([]).live));

{
  const drive = open();
  try {
    drive.vfs.stat("/me/todo.md");
  } catch {
    await drive.vfs.writeFile("/me/todo.md", "# Todo\n\n", { createParents: true });
  }
  drive.close();
}

step("Chat 1 (Monday): the user mentions a task and a preference");
await chat("2026-12-14", "Remind me to renew my passport before March. Also, I only drink oat milk lattes.", [
  {
    calls: [
      { name: "fs_append", args: { path: "/me/todo.md", content: "- [ ] Renew passport (before 1 March)\n" } },
      { name: "memory_remember", args: { tier: "semantic", key: "coffee order", content: "Oat milk latte. No dairy.", tags: ["preference", "food"], source: "user said so" } },
      { name: "fs_write", args: { path: "/me/journal/2026-12-14.md", content: "Added passport renewal. Learned the coffee order.\n" } },
    ],
  },
  { say: "Added the passport renewal to your list and noted the oat milk latte." },
]);

step("Chat 2 (Tuesday): drive reopened, empty chat history");
const answer = await chat("2026-12-15", "I'm ordering coffee for the team. What's mine, and what's still on my list?", [
  { calls: [{ name: "memory_recall", args: { query: "coffee order" } }, { name: "fs_cat", args: { path: "/me/todo.md" } }] },
  { calls: [{ name: "fs_cat", args: { path: "/memory/semantic/coffee-order.md" } }] },
  { say: "Yours is an oat milk latte. Still open: renew your passport before 1 March." },
]);

step("What the drive holds now");
{
  const drive = open();
  show("tree", drive.vfs.tree("/"));
  show("snapshots (one per consolidated chat)", drive.vfs.listSnapshots().map((s) => s.name));
  expect((await drive.vfs.readText("/me/todo.md")).includes("passport"), "todo survived both chats");
  drive.close();
}

if (!process.env.OPENAI_API_KEY && !process.env.ANTHROPIC_API_KEY) expect(answer.includes("oat milk"), "chat 2 recalled chat 1");
if (!keep) rmSync(dir, { recursive: true, force: true });

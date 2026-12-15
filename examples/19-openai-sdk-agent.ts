/**
 * 19 · OpenAI SDK agent: inbox triage
 *
 * The official `openai` client with Chat Completions tool calling. MCPFS's
 * `toOpenAITools` gives you the tool list and `handleToolCall`, which turns a
 * `tool_call` into the `role: "tool"` message to append. The agent sorts a
 * folder of support emails and writes a summary.
 *
 *   pnpm start 19-openai-sdk-agent.ts
 *   OPENAI_API_KEY=… OPENAI_MODEL=… pnpm start 19-openai-sdk-agent.ts      # real model
 */
import OpenAI from "openai";
import type { ChatCompletion, ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { toOpenAITools } from "@cloud-mcpfs/sdk";
import { expect, openDrive, show, step, title } from "./_shared/drive.ts";
import { describeMode, liveModel, ScriptPlayer, type ScriptedTurn } from "./_shared/script.ts";

const drive = openDrive();
const fs = drive.vfs;
await fs.batchWrite(
  [
    { path: "/inbox/001.txt", content: "From: ana@shop.example\nI was charged twice for invoice 4411. Please refund one.\n" },
    { path: "/inbox/002.txt", content: "From: li@corp.example\nThe export button crashes on Safari 18.\n" },
    { path: "/inbox/003.txt", content: "From: sam@cafe.example\nCan I change the card on my subscription?\n" },
  ],
  { createParents: true },
);

title("19 · OpenAI SDK agent: inbox triage");

const script: ScriptedTurn[] = [
  { calls: [{ name: "fs_ls", args: { path: "/inbox" } }] },
  { calls: [{ name: "fs_batch_read", args: { paths: ["/inbox/001.txt", "/inbox/002.txt", "/inbox/003.txt"] } }] },
  {
    calls: [
      { name: "fs_mkdir", args: { path: "/inbox/billing", recursive: true } },
      { name: "fs_mkdir", args: { path: "/inbox/bugs", recursive: true } },
      { name: "fs_mv", args: { from: "/inbox/001.txt", to: "/inbox/billing/001.txt" } },
      { name: "fs_mv", args: { from: "/inbox/003.txt", to: "/inbox/billing/003.txt" } },
      { name: "fs_mv", args: { from: "/inbox/002.txt", to: "/inbox/bugs/002.txt" } },
    ],
  },
  {
    calls: [
      {
        name: "fs_write",
        args: {
          path: "/inbox/SUMMARY.md",
          content: "# Inbox summary\n\n- billing/001: double charge on invoice 4411, refund one\n- billing/003: wants to change subscription card\n- bugs/002: export crashes on Safari 18\n",
        },
      },
    ],
  },
  { say: "Sorted 3 emails: 2 billing, 1 bug. Summary in /inbox/SUMMARY.md." },
];

/** Plays the script through the same `chat.completions.create` shape as the real client. */
function scriptedClient(turns: ScriptedTurn[]) {
  const player = new ScriptPlayer(turns);
  return {
    chat: {
      completions: {
        async create(): Promise<ChatCompletion> {
          const turn = player.next();
          const tool_calls = (turn.calls ?? []).map((c) => ({
            id: player.nextCallId(),
            type: "function" as const,
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          }));
          return {
            id: "scripted",
            object: "chat.completion",
            created: 0,
            model: "scripted",
            choices: [
              {
                index: 0,
                logprobs: null,
                finish_reason: tool_calls.length ? "tool_calls" : "stop",
                message: { role: "assistant", content: turn.say ?? null, refusal: null, ...(tool_calls.length ? { tool_calls } : {}) },
              },
            ],
          };
        },
      },
    },
  };
}

const live = liveModel("openai");
const client = live ? new OpenAI() : scriptedClient(script);
show("model", describeMode(live));

const mcpfs = toOpenAITools(fs, {
  include: ["fs_ls", "fs_cat", "fs_batch_read", "fs_mkdir", "fs_mv", "fs_write"],
  actor: { agent: "triage", scopes: ["read", "write"], allowedPrefixes: ["/inbox"] },
});

step("Agent loop");
const messages: ChatCompletionMessageParam[] = [
  { role: "system", content: "You triage support email in /inbox into /inbox/billing and /inbox/bugs, then write /inbox/SUMMARY.md." },
  { role: "user", content: "Triage today's inbox." },
];

for (let turn = 0; turn < 10; turn++) {
  const completion = await client.chat.completions.create({ model: live?.model ?? "scripted", messages, tools: mcpfs.tools });
  const message = completion.choices[0]!.message;
  messages.push(message);
  const calls = (message.tool_calls ?? []).filter((c) => c.type === "function");
  if (calls.length === 0) {
    show("agent says", message.content ?? "");
    break;
  }
  for (const call of calls) {
    console.log(`    tool  ${call.function.name} ${call.function.arguments.slice(0, 70)}`);
    messages.push(await mcpfs.handleToolCall(call));
  }
}

step("Result");
show("tree", fs.tree("/inbox"));
show("SUMMARY.md", await fs.readText("/inbox/SUMMARY.md").catch(() => "(not written)"));

if (!live) expect(fs.readdir("/inbox/billing").length === 2, "two billing emails filed");
drive.close();

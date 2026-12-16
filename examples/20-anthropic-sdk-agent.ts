/**
 * 20 · Anthropic SDK agent: meeting notes to action items
 *
 * The official `@anthropic-ai/sdk` client with a manual tool-use loop.
 * `toAnthropicTools` gives you the tool list and `handleToolUse`, which turns a
 * `tool_use` block into the `tool_result` block to send back (with `is_error`
 * set when the call fails). The agent reads meeting notes, appends action
 * items to a shared todo file and remembers the decision.
 *
 *   pnpm start 20-anthropic-sdk-agent.ts
 *   ANTHROPIC_API_KEY=… ANTHROPIC_MODEL=<model id> pnpm start 20-anthropic-sdk-agent.ts   # real model
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Message, MessageParam, ToolResultBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { toAnthropicTools } from "@cloud-mcpfs/sdk";
import { expect, openDrive, show, step, title } from "./_shared/drive.ts";
import { describeMode, liveModel, ScriptPlayer, type ScriptedTurn } from "./_shared/script.ts";

const drive = openDrive();
const fs = drive.vfs;
await fs.batchWrite(
  [
    {
      path: "/team/meetings/2026-12-15.md",
      content: [
        "# Billing sync, 15 Dec",
        "- Decided: totals round to whole cents from the January release.",
        "- Priya to update the tax doc by Friday.",
        "- Dev to add a test for 10.05 with 10% tax.",
        "",
      ].join("\n"),
    },
    { path: "/team/TODO.md", content: "# Team todo\n\n- [ ] Rotate the staging API key (Sam)\n" },
  ],
  { createParents: true },
);

title("20 · Anthropic SDK agent: meeting notes to action items");

const script: ScriptedTurn[] = [
  { say: "I'll read the notes and the current todo list.", calls: [{ name: "fs_cat", args: { path: "/team/meetings/2026-12-15.md" } }, { name: "fs_cat", args: { path: "/team/TODO.md" } }] },
  {
    calls: [
      { name: "fs_append", args: { path: "/team/TODO.md", content: "- [ ] Update docs/tax.md for cent rounding, due Friday (Priya)\n- [ ] Add a test for 10.05 at 10% tax (Dev)\n" } },
      { name: "memory_remember", args: { tier: "semantic", key: "rounding decision", content: "Invoice totals round to whole cents from the January release (billing sync, 15 Dec).", source: "/team/meetings/2026-12-15.md" } },
    ],
  },
  { say: "Added 2 action items to /team/TODO.md and saved the rounding decision to memory." },
];

/** Plays the script through the same `messages.create` shape as the real client. */
function scriptedClient(turns: ScriptedTurn[]) {
  const player = new ScriptPlayer(turns);
  return {
    messages: {
      async create(): Promise<Message> {
        const turn = player.next();
        const content: Message["content"] = [
          ...(turn.say ? [{ type: "text" as const, text: turn.say, citations: null }] : []),
          ...(turn.calls ?? []).map((c) => ({ type: "tool_use" as const, id: `toolu_${player.nextCallId()}`, name: c.name, input: c.args, caller: undefined })),
        ] as Message["content"];
        return {
          id: "msg_scripted",
          type: "message",
          role: "assistant",
          model: "scripted",
          content,
          stop_reason: turn.calls?.length ? "tool_use" : "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        } as Message;
      },
    },
  };
}

const live = liveModel("anthropic");
const client = live ? new Anthropic() : scriptedClient(script);
show("model", describeMode(live));

const mcpfs = toAnthropicTools(fs, {
  include: ["fs_cat", "fs_ls", "fs_append", "fs_edit", "memory_remember", "memory_recall"],
  actor: { agent: "notes-agent", scopes: ["read", "write"], allowedPrefixes: ["/team", "/memory"] },
});

step("Agent loop");
const messages: MessageParam[] = [
  { role: "user", content: "Turn today's meeting notes in /team/meetings into action items on /team/TODO.md, and remember any decisions." },
];

for (let turn = 0; turn < 10; turn++) {
  const response = await client.messages.create({
    model: live?.model ?? "scripted",
    max_tokens: 16000,
    system: "You keep the team's todo list in /team/TODO.md. Don't duplicate items. Save decisions with memory_remember.",
    tools: mcpfs.tools as Anthropic.Tool[],
    messages,
  });
  // Send the assistant turn back unchanged, tool_use blocks included.
  messages.push({ role: "assistant", content: response.content });

  for (const block of response.content) if (block.type === "text") show("agent says", block.text);
  if (response.stop_reason === "pause_turn") continue;
  if (response.stop_reason !== "tool_use") break;

  // All tool results for one turn go back in a single user message.
  const results: ToolResultBlockParam[] = [];
  for (const block of response.content) {
    if (block.type !== "tool_use") continue;
    console.log(`    tool  ${block.name} ${JSON.stringify(block.input).slice(0, 70)}`);
    results.push(await mcpfs.handleToolUse({ id: block.id, name: block.name, input: block.input as Record<string, unknown> }));
  }
  messages.push({ role: "user", content: results });
}

step("Result");
show("TODO.md", await fs.readText("/team/TODO.md"));
show("memory", drive.memory.list().map((m) => m.path));

if (!live) expect((await fs.readText("/team/TODO.md")).includes("Priya"), "action items added");
drive.close();

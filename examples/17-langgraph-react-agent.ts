/**
 * 17 · LangGraph ReAct agent with long-term memory
 *
 * `createReactAgent` from LangGraph, with MCPFS memory tools. In the first
 * conversation the agent stores what it learns; in a second, separate
 * conversation (fresh message history) it recalls it from the drive.
 *
 *   pnpm start 17-langgraph-react-agent.ts
 */
import { HumanMessage } from "@langchain/core/messages";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { langChainModel, mcpfsLangChainTools } from "./_shared/langchain.ts";
import { expect, openDrive, show, step, title } from "./_shared/drive.ts";
import { describeMode, type ScriptedTurn } from "./_shared/script.ts";

const drive = openDrive();

title("17 · LangGraph ReAct agent with long-term memory");

const script: ScriptedTurn[] = [
  // Conversation 1
  {
    calls: [
      {
        name: "memory_remember",
        args: { tier: "semantic", key: "answer style", content: "Prefers short answers with a code sample first.", tags: ["preference"], source: "user said so" },
      },
      {
        name: "memory_remember",
        args: { tier: "semantic", key: "stack", content: "Works in TypeScript on Cloudflare Workers with pnpm.", tags: ["profile"], source: "user said so" },
      },
    ],
  },
  { say: "Noted: short answers, code first, TypeScript on Workers." },
  // Conversation 2
  { calls: [{ name: "memory_recall", args: { query: "answer style stack preference", limit: 5 } }] },
  // Recall ranks files; the agent opens the ones it needs.
  { calls: [{ name: "fs_cat", args: { path: "/memory/semantic/answer-style.md" } }, { name: "fs_cat", args: { path: "/memory/semantic/stack.md" } }] },
  { say: "Here's the short version, in TypeScript for Workers:\n\nexport default { fetch: () => new Response(\"ok\") };" },
];

const { model, live } = langChainModel(script);
show("model", describeMode(live));

const agent = createReactAgent({
  llm: model,
  tools: mcpfsLangChainTools(drive.vfs, { include: ["memory_remember", "memory_recall", "memory_list", "fs_cat"] }),
  prompt: "You are a coding assistant. Save lasting facts about the user with memory_remember. Before answering, check memory_recall.",
});

step("Conversation 1: the user introduces themselves");
const first = await agent.invoke({
  messages: [new HumanMessage("Keep answers short and show code first. I use TypeScript on Cloudflare Workers with pnpm.")],
});
show("agent", String(first.messages.at(-1)!.content));

step("What is on the drive now");
show("memory files", drive.memory.list({ tier: "semantic" }).map((m) => m.path));

step("Conversation 2: new history, same drive");
const second = await agent.invoke({ messages: [new HumanMessage("How do I return a plain response?")] });
const toolText = second.messages.filter((m) => m.getType() === "tool").map((m) => String(m.content));
const hits = (JSON.parse(toolText[0] ?? "{}").hits ?? []) as { path: string; score: number }[];
show("recall ranked", hits.map((h) => `${h.score}  ${h.path}`));
show("opened", toolText.slice(1).map((t) => JSON.parse(t).content?.split("---").at(-1)?.trim()));
show("agent", String(second.messages.at(-1)!.content));

if (!live) expect(toolText.some((t) => t.includes("short answers")), "the preference came back from the drive");
drive.close();

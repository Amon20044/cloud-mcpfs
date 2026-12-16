/**
 * Vercel AI SDK glue: MCPFS tools as an AI SDK `ToolSet`, and a model that is
 * either a real provider or a scripted mock from `ai/test`.
 */
import { anthropic } from "@ai-sdk/anthropic";
import { openai } from "@ai-sdk/openai";
import { jsonSchema, tool, type LanguageModel, type ToolSet } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { toVercelAITools, type ToolAdapterOptions, type ToolTarget } from "@cloud-mcpfs/sdk";
import { liveModel, ScriptPlayer, type LiveModel, type ScriptedTurn } from "./script.ts";

/**
 * `toVercelAITools` returns plain JSON Schema. AI SDK 5+ wants a schema object,
 * so wrap each definition with `tool()` + `jsonSchema()` before handing it over.
 */
export function mcpfsToolSet(target: ToolTarget, opts?: ToolAdapterOptions): ToolSet {
  const out: ToolSet = {};
  for (const [name, def] of Object.entries(toVercelAITools(target, opts))) {
    out[name] = tool({
      description: def.description,
      inputSchema: jsonSchema<Record<string, unknown>>(def.inputSchema as Parameters<typeof jsonSchema>[0]),
      execute: (args) => def.execute(args),
    });
  }
  return out;
}

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
};

function scriptedModel(script: ScriptedTurn[]): MockLanguageModelV4 {
  const player = new ScriptPlayer(script);
  const contentFor = (turn: ScriptedTurn) => [
    ...(turn.say ? [{ type: "text" as const, text: turn.say }] : []),
    ...(turn.calls ?? []).map((c) => ({
      type: "tool-call" as const,
      toolCallId: player.nextCallId(),
      toolName: c.name,
      input: JSON.stringify(c.args),
    })),
  ];
  const finishFor = (turn: ScriptedTurn) => ({
    unified: turn.calls?.length ? ("tool-calls" as const) : ("stop" as const),
    raw: undefined,
  });

  return new MockLanguageModelV4({
    doGenerate: async () => {
      const turn = player.next();
      return { content: contentFor(turn), finishReason: finishFor(turn), usage, warnings: [] };
    },
    doStream: async () => {
      const turn = player.next();
      const chunks: unknown[] = [];
      if (turn.say) {
        chunks.push({ type: "text-start", id: "t" });
        for (const word of turn.say.split(/(?<= )/)) chunks.push({ type: "text-delta", id: "t", delta: word });
        chunks.push({ type: "text-end", id: "t" });
      }
      for (const part of contentFor({ calls: turn.calls })) chunks.push(part);
      chunks.push({ type: "finish", finishReason: finishFor(turn), usage });
      // The chunk union is internal to the provider spec; the shapes above follow ai/test's docs.
      return { stream: simulateReadableStream({ chunks, chunkDelayInMs: 5 }) as never };
    },
  });
}

/** A real model when OPENAI_* or ANTHROPIC_* is set, otherwise the script. */
export function aiSdkModel(script: ScriptedTurn[]): { model: LanguageModel; live: LiveModel | null } {
  const live = liveModel();
  if (live?.provider === "openai") return { model: openai(live.model), live };
  if (live?.provider === "anthropic") return { model: anthropic(live.model), live };
  return { model: scriptedModel(script), live: null };
}

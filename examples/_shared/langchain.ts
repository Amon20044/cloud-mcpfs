/**
 * LangChain glue: MCPFS tools as LangChain `StructuredTool`s, and a chat model
 * that is either a real provider or a scripted model that supports `bindTools`.
 */
import { ChatAnthropic } from "@langchain/anthropic";
import { BaseChatModel, type BaseChatModelParams } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import { ChatOpenAI } from "@langchain/openai";
import { toLangChainTools, type ToolAdapterOptions, type ToolTarget } from "@cloud-mcpfs/sdk";
import { liveModel, ScriptPlayer, type LiveModel, type ScriptedTurn } from "./script.ts";

/** MCPFS tools as LangChain tools. LangChain accepts the JSON Schema as is. */
export function mcpfsLangChainTools(target: ToolTarget, opts?: ToolAdapterOptions): StructuredToolInterface[] {
  return toLangChainTools(target, opts).map((spec) =>
    tool(spec.func, { name: spec.name, description: spec.description, schema: spec.schema as Record<string, unknown> }),
  );
}

/** Plays a script as AIMessages with `tool_calls`, so agents and graphs run offline. */
export class ScriptedChatModel extends BaseChatModel {
  private readonly player: ScriptPlayer;

  constructor(script: ScriptedTurn[], fields: BaseChatModelParams = {}) {
    super(fields);
    this.player = new ScriptPlayer(script);
  }

  _llmType(): string {
    return "scripted";
  }

  // Tools are already known to the script; binding returns the same model.
  override bindTools(): this {
    return this;
  }

  async _generate(_messages: BaseMessage[]): Promise<ChatResult> {
    const turn = this.player.next();
    const message = new AIMessage({
      content: turn.say ?? "",
      tool_calls: (turn.calls ?? []).map((c) => ({ id: this.player.nextCallId(), name: c.name, args: c.args, type: "tool_call" as const })),
    });
    return { generations: [{ text: turn.say ?? "", message }] };
  }
}

/** A real chat model when OPENAI_* or ANTHROPIC_* is set, otherwise the script. */
export function langChainModel(script: ScriptedTurn[]): { model: BaseChatModel; live: LiveModel | null } {
  const live = liveModel();
  if (live?.provider === "openai") return { model: new ChatOpenAI({ model: live.model }), live };
  if (live?.provider === "anthropic") return { model: new ChatAnthropic({ model: live.model }), live };
  return { model: new ScriptedChatModel(script), live: null };
}

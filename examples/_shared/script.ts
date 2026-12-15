/**
 * Scripted turns stand in for a real model when no API key is set, so every
 * example runs offline and in CI with the same tool calls a model would make.
 *
 * Set a provider key and model to swap the script for a real model:
 *   OPENAI_API_KEY + OPENAI_MODEL        (Vercel AI SDK, LangChain, OpenAI SDK examples)
 *   ANTHROPIC_API_KEY + ANTHROPIC_MODEL  (Vercel AI SDK, LangChain, Anthropic SDK examples)
 */

export interface ScriptedToolCall {
  name: string;
  args: Record<string, unknown>;
}

/** One model turn: optional text, optional tool calls. A turn with no calls ends the run. */
export interface ScriptedTurn {
  say?: string;
  calls?: ScriptedToolCall[];
}

export type Provider = "openai" | "anthropic";

export interface LiveModel {
  provider: Provider;
  model: string;
}

/** The real model to use, or null to play the script. */
export function liveModel(prefer?: Provider): LiveModel | null {
  const env = process.env;
  const openai = env.OPENAI_API_KEY && env.OPENAI_MODEL ? { provider: "openai" as const, model: env.OPENAI_MODEL } : null;
  const anthropic =
    env.ANTHROPIC_API_KEY && env.ANTHROPIC_MODEL ? { provider: "anthropic" as const, model: env.ANTHROPIC_MODEL } : null;
  if (prefer === "openai") return openai;
  if (prefer === "anthropic") return anthropic;
  return openai ?? anthropic;
}

export function describeMode(live: LiveModel | null): string {
  return live
    ? `live model: ${live.provider} ${live.model}`
    : "scripted model (set OPENAI_API_KEY + OPENAI_MODEL or ANTHROPIC_API_KEY + ANTHROPIC_MODEL for a real one)";
}

/** Plays a script one turn per call; after the last turn it keeps returning a closing line. */
export class ScriptPlayer {
  private readonly turns: ScriptedTurn[];
  private index = 0;
  private callCounter = 0;

  constructor(turns: ScriptedTurn[]) {
    this.turns = turns;
  }

  next(): ScriptedTurn {
    const turn = this.turns[this.index] ?? { say: "Done." };
    this.index += 1;
    return turn;
  }

  nextCallId(): string {
    this.callCounter += 1;
    return `call_${this.callCounter}`;
  }
}

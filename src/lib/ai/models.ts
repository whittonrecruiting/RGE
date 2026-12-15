import { generateObject, generateText, isStepCount, Output, type ToolSet } from "ai";
import { anthropic } from "@ai-sdk/anthropic";
import type { ZodType } from "zod";

export const MODELS = { extract: "claude-sonnet-5-5", discovery: "claude-sonnet-5-5", draft: "claude-sonnet-5-5", bulk: "claude-haiku-5-5" } as const;
export type ModelId = (typeof MODELS)[keyof typeof MODELS];

/** What one paid call used. Numbers the provider does not report are 0. */
export type AiUsage = { inputTokens: number; outputTokens: number; webSearches: number };
export const NO_USAGE: AiUsage = { inputTokens: 0, outputTokens: 0, webSearches: 0 };

/**
 * List prices in USD per million tokens, from the Anthropic pricing in the claude-api skill
 * (model table cached 2026-11-03). Haiku 5.5 is priced for prompts up to 100K tokens; longer
 * prompts cost more, which this estimate does not model. The only place to change prices.
 */
export const PRICES: Record<ModelId, { inputPerMTok: number; outputPerMTok: number }> = {
  "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10 },
  "claude-haiku-5-5": { inputPerMTok: 0.1, outputPerMTok: 0.5 },
};

/** Web search is billed per search, on top of tokens. */
export const WEB_SEARCH_USD_PER_1000 = 10;

/** Estimated cost in USD of one call's usage. */
export function costUsd(model: ModelId, usage: AiUsage, prices = PRICES): number {
  const p = prices[model];
  return (
    (usage.inputTokens * p.inputPerMTok + usage.outputTokens * p.outputPerMTok) / 1_000_000 +
    (usage.webSearches * WEB_SEARCH_USD_PER_1000) / 1000
  );
}

/**
 * Asks the model for structured output. Callers pass this in (deps) so tests can fake it.
 * When `tools` is given (provider tools such as web search) the model may use them before it
 * answers; the answer is still validated against `schema`. onUsage receives the token and web
 * search counts once the model has answered (a fake may never call it: usage then stays 0).
 */
export type GenerateFn = <T>(args: {
  schema: ZodType<T>;
  system: string;
  prompt: string;
  tools?: Record<string, unknown>;
  /** Defaults to MODELS.extract. */
  model?: ModelId;
  onUsage?: (usage: AiUsage) => void;
  /** Cancels the call, for example when the cron tick's deadline is near. */
  abortSignal?: AbortSignal;
}) => Promise<T>;

const count = (n: number | undefined) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0);

export const defaultGenerate: GenerateFn = async ({ schema, system, prompt, tools, model = MODELS.extract, onUsage, abortSignal }) => {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY is not set. Set it in .env.local to use AI extraction.");
  }
  if (tools && Object.keys(tools).length > 0) {
    // Steps that finished are summed as they end, so a call that is aborted or fails part way still
    // reports what its finished steps used. The step in flight when it stopped reports nothing: the
    // SDK gives no usage for it.
    const partial: AiUsage = { inputTokens: 0, outputTokens: 0, webSearches: 0 };
    let result;
    try {
      result = await generateText({
        model: anthropic(model),
        system,
        prompt,
        tools: tools as ToolSet,
        output: Output.object({ schema }),
        stopWhen: isStepCount(6),
        abortSignal,
        onStepEnd: (step) => {
          partial.inputTokens += count(step.usage?.inputTokens);
          partial.outputTokens += count(step.usage?.outputTokens);
          partial.webSearches += (step.toolCalls ?? []).filter((c) => c.toolName === "web_search").length;
        },
      });
    } catch (e) {
      onUsage?.(partial);
      throw e;
    }
    // result.usage and result.toolCalls cover the last step only; the model may search in earlier steps.
    onUsage?.({
      inputTokens: count(result.totalUsage?.inputTokens),
      outputTokens: count(result.totalUsage?.outputTokens),
      webSearches: (result.steps ?? []).reduce(
        (n, step) => n + (step.toolCalls ?? []).filter((c) => c.toolName === "web_search").length,
        0,
      ),
    });
    return result.output;
  }
  // A single call: when it is aborted the SDK reports no usage for it, so nothing is recorded.
  const result = await generateObject({ model: anthropic(model), schema, system, prompt, abortSignal });
  onUsage?.({ inputTokens: count(result.usage?.inputTokens), outputTokens: count(result.usage?.outputTokens), webSearches: 0 });
  return result.object;
};

let testGenerate: GenerateFn | undefined;

/** Test only: replace the model call used by server actions. */
export function setTestGenerate(fn: GenerateFn | undefined): void {
  if (process.env.NODE_ENV !== "test") throw new Error("setTestGenerate is only available when NODE_ENV is 'test'");
  testGenerate = fn;
}

/** The model call server actions use. */
export function getGenerate(): GenerateFn {
  return testGenerate ?? defaultGenerate;
}

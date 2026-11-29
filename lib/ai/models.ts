// The only place model IDs live. Prices are USD per 1M tokens from
// https://ai-gateway.vercel.sh/v1/models (checked 2026-11-08), used for cost
// estimates in logs and evals, never for billing.

// The team is on the AI Gateway free tier (checked 2026-11-08): only some
// models are allowed (Haiku 5.5, Gemini 3.x and GPT-6 Luna return 403) and each
// model is limited to 5 requests per minute. Free-tier models that answered:
// gemini-2.5-flash-lite, gemini-2.5-flash, gpt-5-nano, gpt-4.1-nano,
// ministral-14b, nova-lite. The pair was picked by `pnpm eval` (results in
// lib/ai/evals/results): Flash-Lite met every target at ~$0.0002 a draft;
// Flash also passes (slower, pricier) and has its own rate-limit bucket.
// gpt-4.1-nano missed the quantity target and gpt-5-nano (a reasoning model)
// timed out, so the fallback stays on Google despite the shared provider.
export const MODELS = {
  primary: "google/gemini-2.5-flash-lite",
  fallback: "google/gemini-2.5-flash",
  // The tool-calling assistant: Flash-Lite often returned an empty answer
  // after a tool result (assistant.eval.ts); Flash answered every case.
  assistant: "google/gemini-2.5-flash",
} as const;

// Gemini API models that stand in for the gateway models above when
// GOOGLE_GENERATIVE_AI_API_KEY is set (lib/ai/provider.ts), paid by the Google
// Cloud credits. Not the same ids: the Gemini API shuts gemini-2.5-flash down on
// 2026-12-01 and limits 2.5 models to accounts that already used them, so the
// direct path uses the current stable models (checked 2026-11-26 on
// aistudio.google.com/docs/models). Measure a change with
// `EVAL_MODEL=direct:<id> pnpm eval` before shipping it. Measured 2026-11-29
// (lib/ai/evals/results): 3.5-flash-lite met every draft target at ~1.6 s;
// 3.8-flash answered 7/7 assistant cases.
export const DIRECT_MODELS: Record<string, string> = {
  "google/gemini-2.5-flash-lite": "gemini-3.5-flash-lite",
  "google/gemini-2.5-flash": "gemini-3.8-flash",
};

export const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  "google/gemini-2.5-flash-lite": { input: 0.1, output: 0.4 },
  "google/gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "openai/gpt-5-nano": { input: 0.05, output: 0.4 },
  "openai/gpt-4.1-nano": { input: 0.1, output: 0.4 },
  "mistral/ministral-14b": { input: 0.2, output: 0.2 },
  "amazon/nova-lite": { input: 0.06, output: 0.24 },
  "anthropic/claude-haiku-5.5": { input: 0.1, output: 0.5 },
  // DIRECT_MODELS, at the gateway's list price for the same Google model
  // (checked 2026-11-29); the Gemini API bills its own list price.
  "google/gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  "google/gemini-3.8-flash": { input: 0.75, output: 3.75 },
};

/** Estimated USD cost of one call; 0 for models without a listed price. A Gemini
 *  API id ("gemini-3.8-flash", or "direct:gemini-3.8-flash" in evals) is priced
 *  as the same Google model on the gateway. */
export function estimateCostUsd(
  modelId: string,
  usage: { inputTokens: number; outputTokens: number },
): number {
  const price = MODEL_PRICES[modelId] ?? MODEL_PRICES[`google/${modelId.replace(/^direct:/, "")}`];
  if (!price) return 0;
  return (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000;
}

/** AI Gateway provider options shared by every call: a different-provider
 *  fallback, a per-feature tag for spend reports, and no prompt training.
 *  Evals turn the fallback off so they measure one model. */
export function gatewayOptions({ feature, user, fallback = true }: { feature: string; user?: string; fallback?: boolean }) {
  return {
    gateway: {
      ...(fallback ? { models: [MODELS.fallback] } : {}),
      tags: [`feature:${feature}`],
      ...(user ? { user } : {}),
      disallowPromptTraining: true,
    },
  };
}

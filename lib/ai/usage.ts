import { after } from "next/server";
import { estimateCostUsd } from "./models";

// One row per AI call in ai_calls (scripts/add-ai-calls.ts), for the admin's
// AI usage page: which feature, which model answered, tokens, estimated cost
// and time. No prompt or answer text is stored, only counts.

export type AiCallEntry = {
  feature: string;
  /** The model that answered (the fallback when the primary failed). */
  model: string;
  ok: boolean;
  /** Error name and HTTP status only, never a message (it can echo input). */
  error?: string;
  inputTokens: number;
  outputTokens: number;
  ms: number;
};

type Env = Record<string, string | undefined>;

/** Production traffic only: local runs, previews and evals share the
 *  production database and would skew the numbers. */
export function shouldRecord(env: Env = process.env): boolean {
  return env.VERCEL_ENV === "production" && Boolean(env.DATABASE_URL);
}

export function toAiCallRow(entry: AiCallEntry) {
  return {
    feature: entry.feature,
    model: entry.model,
    ok: entry.ok,
    error: entry.error || null,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    costUsd: estimateCostUsd(entry.model, entry).toFixed(6),
    ms: entry.ms,
  };
}

/**
 * Saves the call after the response is sent, so logging never slows or breaks
 * the feature. The database module loads lazily: this file is imported by code
 * that unit tests and evals run without a database.
 */
export function recordAiCall(entry: AiCallEntry, env: Env = process.env): void {
  if (!shouldRecord(env)) return;
  const save = async () => {
    try {
      const [{ db }, { aiCalls }] = await Promise.all([import("@/db"), import("@/db/schema")]);
      await db.insert(aiCalls).values(toAiCallRow(entry));
    } catch (err) {
      console.warn(`ai-log failed: ${err instanceof Error ? err.name : "unknown"}`);
    }
  };
  try {
    after(save);
  } catch {
    // Outside a request (a script): save now instead.
    void save();
  }
}

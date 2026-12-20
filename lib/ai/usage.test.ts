import { describe, expect, it } from "vitest";
import { shouldRecord, toAiCallRow } from "./usage";
import { percentile, summarizeAiCalls, type AiCallRow } from "./usage-summary";

describe("shouldRecord", () => {
  it("logs production traffic only", () => {
    expect(shouldRecord({ VERCEL_ENV: "production", DATABASE_URL: "postgres://x" })).toBe(true);
    // Local runs and evals share the production database, so they must not log.
    expect(shouldRecord({ DATABASE_URL: "postgres://x" })).toBe(false);
    expect(shouldRecord({ VERCEL_ENV: "preview", DATABASE_URL: "postgres://x" })).toBe(false);
    expect(shouldRecord({ VERCEL_ENV: "production" })).toBe(false);
  });
});

describe("toAiCallRow", () => {
  it("prices the call from the model that answered", () => {
    const row = toAiCallRow({
      feature: "order-draft",
      model: "gemini-3.5-flash-lite",
      ok: true,
      inputTokens: 1_000_000,
      outputTokens: 0,
      ms: 900,
    });
    expect(row).toMatchObject({ feature: "order-draft", ok: true, error: null, ms: 900 });
    expect(Number(row.costUsd)).toBeCloseTo(0.3);
  });

  it("keeps a failure's error label", () => {
    const row = toAiCallRow({ feature: "studio", model: "x/unknown", ok: false, error: "AI_APICallError:429", inputTokens: 0, outputTokens: 0, ms: 50 });
    expect(row.error).toBe("AI_APICallError:429");
    expect(row.costUsd).toBe("0.000000");
  });
});

describe("percentile", () => {
  it("uses the nearest rank", () => {
    expect(percentile([5, 1, 4, 2, 3], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile([], 50)).toBe(0);
  });
});

describe("summarizeAiCalls", () => {
  const at = new Date("2026-12-20T03:00:00Z");
  const row = (o: Partial<AiCallRow>): AiCallRow => ({
    feature: "order-draft",
    model: "gemini-3.5-flash-lite",
    ok: true,
    inputTokens: 500,
    outputTokens: 250,
    costUsd: 0.001,
    ms: 1000,
    createdAt: at,
    ...o,
  });

  it("groups by feature, busiest first, with totals", () => {
    const s = summarizeAiCalls([
      row({ ms: 1000 }),
      row({ ms: 3000 }),
      row({ ok: false, ms: 15000, costUsd: 0, inputTokens: 0, outputTokens: 0 }),
      row({ feature: "assistant", model: "gemini-3.8-flash", costUsd: 0.01, ms: 4000 }),
    ]);
    expect(s.features.map((f) => f.feature)).toEqual(["order-draft", "assistant"]);
    const draft = s.features[0];
    expect(draft).toMatchObject({ calls: 3, failures: 1, inputTokens: 1000, outputTokens: 500 });
    expect(draft.failureRate).toBeCloseTo(1 / 3);
    // Latency is measured on answers only; a timeout would skew it.
    expect(draft.p50Ms).toBe(1000);
    expect(draft.p95Ms).toBe(3000);
    expect(draft.costUsd).toBeCloseTo(0.002);
    expect(draft.models).toEqual(["gemini-3.5-flash-lite"]);
    expect(s.total).toMatchObject({ calls: 4, failures: 1 });
    expect(s.total.costUsd).toBeCloseTo(0.012);
  });

  it("is empty with no calls", () => {
    expect(summarizeAiCalls([])).toEqual({ features: [], total: { calls: 0, failures: 0, costUsd: 0 } });
  });
});

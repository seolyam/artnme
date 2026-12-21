// Pure summaries of ai_calls rows for the admin's AI usage page.

export type AiCallRow = {
  feature: string;
  model: string;
  ok: boolean;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  ms: number;
  createdAt: Date;
};

export type FeatureSummary = {
  feature: string;
  calls: number;
  failures: number;
  failureRate: number;
  /** Over answered calls only; a timeout would skew it. */
  p50Ms: number;
  p95Ms: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  models: string[];
};

/** Nearest-rank percentile; 0 for no values. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function summarizeAiCalls(rows: AiCallRow[]): {
  features: FeatureSummary[];
  total: { calls: number; failures: number; costUsd: number };
} {
  const byFeature = new Map<string, AiCallRow[]>();
  for (const r of rows) {
    const list = byFeature.get(r.feature);
    if (list) list.push(r);
    else byFeature.set(r.feature, [r]);
  }

  const features = [...byFeature.entries()].map(([feature, list]): FeatureSummary => {
    const answered = list.filter((r) => r.ok).map((r) => r.ms);
    const failures = list.length - answered.length;
    return {
      feature,
      calls: list.length,
      failures,
      failureRate: failures / list.length,
      p50Ms: percentile(answered, 50),
      p95Ms: percentile(answered, 95),
      inputTokens: list.reduce((n, r) => n + r.inputTokens, 0),
      outputTokens: list.reduce((n, r) => n + r.outputTokens, 0),
      costUsd: list.reduce((n, r) => n + r.costUsd, 0),
      models: [...new Set(list.map((r) => r.model))],
    };
  });
  features.sort((a, b) => b.calls - a.calls);

  return {
    features,
    total: {
      calls: rows.length,
      failures: features.reduce((n, f) => n + f.failures, 0),
      costUsd: features.reduce((n, f) => n + f.costUsd, 0),
    },
  };
}

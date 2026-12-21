import Link from "next/link";
import { redirect } from "next/navigation";
import { desc, gte, sql } from "drizzle-orm";
import { getMe } from "@/app/actions/staff";
import { PageHeader } from "@/components/dashboard/page-header";
import { db } from "@/db";
import { aiCalls } from "@/db/schema";
import { summarizeAiCalls } from "@/lib/ai/usage-summary";
import { cn } from "@/lib/utils";

// Admin-only view of the AI usage log (lib/ai/usage.ts): calls, failures,
// latency and estimated cost per feature. Production traffic only.

const RANGES = [7, 30, 90] as const;
const usd = (n: number) => `$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`;
const secs = (ms: number) => (ms ? `${(ms / 1000).toFixed(1)} s` : "–");
const count = (n: number) => n.toLocaleString("en-US");

export default async function AiUsagePage({ searchParams }: { searchParams: Promise<{ days?: string }> }) {
  const me = await getMe();
  if (me.role !== "admin") redirect("/dashboard");

  const sp = await searchParams;
  const days = RANGES.find((d) => String(d) === sp.days) ?? 30;

  const rows = await db
    .select({
      feature: aiCalls.feature,
      model: aiCalls.model,
      ok: aiCalls.ok,
      inputTokens: aiCalls.inputTokens,
      outputTokens: aiCalls.outputTokens,
      costUsd: aiCalls.costUsd,
      ms: aiCalls.ms,
      createdAt: aiCalls.createdAt,
    })
    .from(aiCalls)
    .where(gte(aiCalls.createdAt, sql`now() - make_interval(days => ${days})`))
    .orderBy(desc(aiCalls.createdAt));
  const { features, total } = summarizeAiCalls(rows.map((r) => ({ ...r, costUsd: Number(r.costUsd) })));

  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader
        eyebrow="Admin only"
        title="AI usage"
        description="Every AI call in production: how often each feature runs, how often it fails, how long it takes and what it costs. Costs are estimates from list prices, not the bill."
        actions={
          <nav aria-label="Range" className="flex gap-0.5 bg-surface-container-high p-0.5">
            {RANGES.map((d) => (
              <Link
                key={d}
                href={`/dashboard/ai?days=${d}`}
                aria-current={d === days ? "page" : undefined}
                className={cn(
                  "spec flex min-h-10 items-center px-4 text-[10px] tracking-[0.08em]",
                  d === days ? "bg-surface-container-lowest text-on-surface" : "text-on-surface-variant hover:text-on-surface",
                )}
              >
                {d} days
              </Link>
            ))}
          </nav>
        }
      />

      <dl className="grid grid-cols-3 gap-px border border-outline-variant/60 bg-outline-variant/60">
        {[
          { label: "Calls", value: count(total.calls) },
          { label: "Failed", value: total.calls ? `${((total.failures / total.calls) * 100).toFixed(1)}%` : "–" },
          { label: "Est. cost", value: usd(total.costUsd) },
        ].map((s) => (
          <div key={s.label} className="bg-surface p-4">
            <dt className="spec text-[10px] text-on-surface-variant">{s.label}</dt>
            <dd className="mt-1 font-headline text-2xl font-bold tabular-nums">{s.value}</dd>
          </div>
        ))}
      </dl>

      {features.length === 0 ? (
        <p className="text-sm text-on-surface-variant">No AI calls in the last {days} days.</p>
      ) : (
        <div className="overflow-x-auto border border-outline-variant/60">
          <table className="w-full text-sm">
            <thead>
              <tr className="spec border-b border-outline-variant/60 text-left text-[10px] text-on-surface-variant">
                <th className="p-3 font-normal">Feature</th>
                <th className="p-3 text-right font-normal">Calls</th>
                <th className="p-3 text-right font-normal">Failed</th>
                <th className="p-3 text-right font-normal">Typical</th>
                <th className="p-3 text-right font-normal">Slowest 5%</th>
                <th className="p-3 text-right font-normal">Tokens in / out</th>
                <th className="p-3 text-right font-normal">Est. cost</th>
                <th className="p-3 font-normal">Models</th>
              </tr>
            </thead>
            <tbody>
              {features.map((f) => (
                <tr key={f.feature} className="border-b border-outline-variant/30 last:border-0">
                  <td className="p-3 font-semibold">{f.feature}</td>
                  <td className="p-3 text-right tabular-nums">{count(f.calls)}</td>
                  <td className={cn("p-3 text-right tabular-nums", f.failureRate > 0.05 && "text-red-600 dark:text-red-400")}>
                    {(f.failureRate * 100).toFixed(1)}%
                  </td>
                  <td className="p-3 text-right tabular-nums">{secs(f.p50Ms)}</td>
                  <td className="p-3 text-right tabular-nums">{secs(f.p95Ms)}</td>
                  <td className="p-3 text-right tabular-nums">
                    {count(f.inputTokens)} / {count(f.outputTokens)}
                  </td>
                  <td className="p-3 text-right tabular-nums">{usd(f.costUsd)}</td>
                  <td className="p-3 text-xs text-on-surface-variant">{f.models.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

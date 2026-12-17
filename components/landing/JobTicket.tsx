import { cn } from "@/lib/utils";

export type Station = { label: string; stamp: string };

/**
 * The shop's job ticket on paper: header fields, then one box per station
 * that gets a red rubber stamp once the job has passed it. The same ticket
 * runs down the home page and shows a customer's real order on /track.
 */
export function JobTicket({
  jobNo,
  fields,
  stations,
  stamped,
  current,
  compact = false,
  className,
}: {
  jobNo: string;
  fields?: { label: string; value: string }[];
  stations: Station[];
  /** How many stations have been stamped, from the first. */
  stamped: number;
  /** Index of the station the job is at now, marked for screen readers. */
  current?: number;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "relative bg-[#f4f1ec] text-[#161514] shadow-[0_30px_60px_rgba(0,0,0,0.35)]",
        compact ? "px-3 pb-3 pt-2.5" : "px-6 pb-7 pt-5 md:px-7",
        className,
      )}
    >
      <div className="flex items-baseline justify-between gap-4 border-b-2 border-[#161514] pb-2.5">
        <p className="spec text-[11px] font-bold tracking-[0.2em] md:text-xs">{compact ? "Job ticket" : "Art 'n Me · Job ticket"}</p>
        <p className="spec text-[11px] tracking-[0.2em] text-[#4c4542] md:text-xs">№ {jobNo}</p>
      </div>

      {fields && !compact && (
        <dl className="mt-1">
          {fields.map((f) => (
            <div key={f.label} className="flex gap-4 border-b border-dashed border-[#161514]/30 py-2.5">
              <dt className="spec w-20 shrink-0 pt-0.5 text-[11px] text-[#4c4542]">{f.label}</dt>
              <dd className="min-w-0 font-headline text-[15px] font-bold leading-snug">{f.value}</dd>
            </div>
          ))}
        </dl>
      )}

      <ol
        aria-label="Stations"
        className={cn(
          "grid gap-px bg-[#161514]/25",
          compact ? "mt-2.5 grid-cols-4" : stations.length > 4 ? "mt-5 grid-cols-2 sm:grid-cols-3" : "mt-5 grid-cols-2",
        )}
      >
        {stations.map((s, i) => {
          const done = i < stamped;
          return (
            <li
              key={s.label}
              aria-current={current === i ? "step" : undefined}
              className={cn(
                "relative flex flex-col justify-between bg-[#f4f1ec]",
                compact ? "min-h-14 p-1.5" : "min-h-28 p-3",
              )}
            >
              <span className={cn("spec text-[#4c4542]", compact ? "text-[9px] tracking-[0.12em]" : "text-[11px]")}>
                {String(i + 1).padStart(2, "0")} {!compact && s.label}
                <span className="sr-only">{compact && ` ${s.label}`}{done ? ", done" : ", not yet"}</span>
              </span>
              {done && (
                <span
                  aria-hidden
                  className={cn(
                    "stamp stamp-land self-center text-[#c8161c]",
                    compact ? "text-[9px] !tracking-[0.08em]" : "text-[13px] md:text-sm",
                  )}
                  style={{ "--stamp-rot": `${i % 2 ? 5 : -7}deg` } as React.CSSProperties}
                >
                  {s.stamp}
                </span>
              )}
            </li>
          );
        })}
      </ol>

      {/* Perforated tear-off edge */}
      <div aria-hidden className="perforation absolute inset-x-0 -bottom-[7px] [--bg:var(--background)]" />
    </div>
  );
}

"use client";

import Link from "next/link";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { JobTicket, type Station } from "@/components/landing/JobTicket";
import { LineReveal } from "@/components/motion/line-reveal";
import { ArrowRight } from "@/components/motion/icons";
import { SITE } from "@/lib/site";
import { cn } from "@/lib/utils";

/** The four stations every job passes, named as they are on a customer's tracking link. */
const RUN: (Station & { title: string; body: string })[] = [
  {
    label: "Received",
    stamp: "Received",
    title: "Send it in",
    body: "Fill out the quote form, upload your file, or build a mockup in the 3D Studio. A sketch on paper is fine too.",
  },
  {
    label: "Designing",
    stamp: "Designing",
    title: "Proof and price",
    body: "We send a digital proof and a firm price, usually within one to two production hours. Nothing prints until you approve it.",
  },
  {
    label: "Printing",
    stamp: "Printing",
    title: "Press time",
    body: "A deposit locks your slot and the job moves from design to print on our floor. Jerseys go on to sewing after the press.",
  },
  {
    label: "Ready",
    stamp: "Ready",
    title: "Pick it up",
    body: `We message you when it's ready. Collect it at ${SITE.addressLine1}, Monday to Saturday, 9AM to 6PM.`,
  },
];

const REDUCE_QUERY = "(prefers-reduced-motion: reduce)";
const subscribeReduce = (onChange: () => void) => {
  const mq = window.matchMedia(REDUCE_QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
};

/**
 * Reduced-motion preference that hydrates cleanly: the server and the first
 * client render both read `false` (getServerSnapshot), then React re-renders
 * with the real value. Reading matchMedia directly during the first render
 * would make the HTML differ from the server's and throw a hydration error.
 */
function usePrefersReducedMotion() {
  return useSyncExternalStore(subscribeReduce, () => window.matchMedia(REDUCE_QUERY).matches, () => false);
}

/**
 * The signature section: one job ticket rides down the page and gets stamped
 * as each station passes the middle of the screen. Scroll position is the only
 * input, so scrolling back never un-stamps a station (paper doesn't un-ink).
 */
export function TheRun() {
  const reduce = usePrefersReducedMotion();
  const [reached, setReached] = useState(0);
  const refs = useRef<(HTMLElement | null)[]>([]);

  useEffect(() => {
    // Reduced motion shows every stamp at once (see `stamped` below); nothing to observe.
    if (reduce) return;
    // A thin band across the middle of the viewport: a station counts once it crosses it.
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const i = refs.current.indexOf(e.target as HTMLElement);
          setReached((r) => Math.max(r, i + 1));
        }
      },
      { rootMargin: "-45% 0px -45% 0px" },
    );
    refs.current.forEach((el) => el && io.observe(el));
    return () => io.disconnect();
  }, [reduce]);

  const stamped = reduce ? RUN.length : reached;
  const ticket = {
    jobNo: "Yours next",
    stations: RUN,
    stamped,
  };

  return (
    <section className="relative mx-auto max-w-[1360px] px-4 pb-24 pt-32 md:px-6 md:pt-40">
      <div className="mb-16 flex flex-wrap items-end justify-between gap-8">
        <div>
          <p className="spec mb-4 text-accent-ink">How a job moves</p>
          <LineReveal
            as="h2"
            inView
            className="font-headline text-[clamp(2.75rem,6vw,5.5rem)] font-bold uppercase leading-[0.9] tracking-[-0.045em]"
            lines={[{ text: "Four stations." }, { text: "Four stamps.", className: "text-brand" }]}
          />
        </div>
        <p className="max-w-sm leading-relaxed text-on-surface-variant">
          Every order gets a job ticket that is stamped at each station. Your tracking link shows the
          same ticket, so you always know where your job is.
        </p>
      </div>

      {/* Phone: a compact ticket pinned to the top of the screen while the stations scroll under it */}
      <div className="sticky top-3 z-20 mb-6 lg:hidden">
        <JobTicket {...ticket} compact />
      </div>

      <div className="grid gap-10 lg:grid-cols-12">
        <div className="hidden lg:col-span-5 lg:block">
          <div className="sticky top-28">
            <JobTicket
              {...ticket}
              fields={[
                { label: "Job", value: "Your shirts, jerseys, mugs or tarp" },
                { label: "Press", value: "DTF · Sublimation · Large format" },
                { label: "Pickup", value: `${SITE.addressLine1}, Silay` },
              ]}
              className="-rotate-[1.5deg]"
            />
            <p className="spec mt-8 text-[13px] text-on-surface-variant" aria-live="polite">
              {stamped === 0 ? "Scroll to run the job" : stamped < RUN.length ? `At station 0${stamped}` : "Ready for pickup"}
            </p>
          </div>
        </div>

        <ol className="lg:col-span-7">
          {RUN.map((s, i) => {
            const done = i < stamped;
            return (
              <li
                key={s.label}
                ref={(el) => {
                  refs.current[i] = el;
                }}
                className="relative flex min-h-[46vh] flex-col justify-center border-t border-outline-variant/40 py-14 lg:min-h-[56vh]"
              >
                <span
                  aria-hidden
                  className={cn(
                    "absolute left-0 top-[-1px] h-0.5 w-full origin-left bg-brand transition-transform duration-700 ease-[var(--ease-press)]",
                    done ? "scale-x-100" : "scale-x-0",
                  )}
                />
                <p className="spec flex items-center gap-4 text-on-surface-variant">
                  <span className={cn("transition-colors duration-500", done && "text-accent-ink")}>
                    Station {String(i + 1).padStart(2, "0")}
                  </span>
                  <span aria-hidden className="h-px w-10 bg-outline-variant" />
                  {s.label}
                </p>
                <h3
                  className={cn(
                    "mt-5 font-headline text-[clamp(2.5rem,5.5vw,5rem)] font-bold uppercase leading-[0.9] tracking-[-0.045em] transition-colors duration-500",
                    done ? "text-on-surface" : "text-on-surface-variant/60",
                  )}
                >
                  {s.title}
                </h3>
                <p className="mt-5 max-w-md text-lg leading-relaxed text-on-surface-variant">{s.body}</p>
                {i === 0 && (
                  <Link
                    href="/quote"
                    className="ink-fill mt-8 inline-flex min-h-14 w-fit items-center gap-3.5 bg-brand px-7 font-headline text-sm font-bold uppercase tracking-[0.14em] text-white"
                  >
                    Start your ticket
                    <ArrowRight className="ink-arrow" />
                  </Link>
                )}
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}

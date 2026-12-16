import Link from "next/link";

import { LineReveal } from "@/components/motion/line-reveal";
import { ArrowRight, RegistrationMark } from "@/components/motion/icons";

/** The 404: a misprint pulled off the line and stamped, with the ways back. */
export function NotFoundView() {
  return (
    <main className="relative mx-auto flex min-h-[70vh] w-full md:min-h-[90vh] max-w-[1360px] flex-col overflow-hidden px-4 pb-24 pt-36 md:px-6 md:pt-44">
      <div
        aria-hidden
        className="halftone pointer-events-none absolute -right-24 top-1/4 h-[480px] w-[480px] opacity-30 [mask-image:radial-gradient(circle,#000_0%,transparent_68%)]"
      />
      <RegistrationMark className="animate-spin-slow absolute right-8 top-32 h-16 w-16 text-on-surface-variant xl:hidden" />
      {/* Desktop: the rejected sheet itself, pulled from the run. Process colors printed off register. */}
      <figure
        aria-hidden
        className="peel-in pointer-events-none absolute right-12 top-40 hidden w-[min(30vw,420px)] rotate-[4deg] bg-[#f4f1ec] p-5 text-[#161514] shadow-[0_24px_60px_rgba(0,0,0,0.45)] xl:block"
        style={{ "--peel-delay": "0.35s" } as React.CSSProperties}
      >
        <svg viewBox="0 0 400 460" className="block w-full" fill="none">
          {/* crop marks */}
          <g stroke="#161514" strokeWidth="1.5">
            <path d="M0 24h16M24 0v16M376 0v16M384 24h16M0 436h16M24 444v16M376 444v16M384 436h16" />
          </g>
          {/* color bar: solids, then 50% tints */}
          <g>
            {["#00a0e3", "#e4007c", "#ffe600", "#161514"].map((c, i) => (
              <g key={c}>
                <rect x={40 + i * 40} y={36} width={36} height={22} fill={c} />
                <rect x={200 + i * 40} y={36} width={36} height={22} fill={c} opacity={0.5} />
              </g>
            ))}
          </g>
          {/* one target per plate, each plate landing a few millimetres off */}
          {[
            ["#00a0e3", 0, 0],
            ["#e4007c", 9, 6],
            ["#ffe600", -7, 8],
            ["#161514", 3, -4],
          ].map(([c, dx, dy]) => (
            <g
              key={c as string}
              transform={`translate(${200 + (dx as number)} ${250 + (dy as number)})`}
              stroke={c as string}
              strokeWidth="5"
              style={{ mixBlendMode: "multiply" }}
            >
              <circle r="118" />
              <circle r="62" />
              <path d="M-160 0H160M0 -160V160" />
            </g>
          ))}
        </svg>
        <figcaption className="spec mt-4 flex justify-between text-[11px] text-[#4c4542]">
          <span>Sheet 404</span>
          <span>Off register</span>
        </figcaption>
      </figure>

      <p className="spec mb-6 text-accent-ink">Error 404 · Misprint</p>
      <div className="relative w-fit">
        <LineReveal
          className="font-headline text-[clamp(8rem,38vw,20rem)] font-bold uppercase leading-[0.8] tracking-[-0.07em]"
          lines={[{ text: "404", misregister: true }]}
        />
        <span
          aria-hidden
          className="stamp stamp-land mt-4 bg-background/80 text-lg text-accent-ink sm:absolute sm:-right-10 sm:bottom-[18%] sm:mt-0 md:-right-16 md:text-3xl"
          style={{ "--stamp-delay": "0.7s", "--stamp-rot": "-11deg" } as React.CSSProperties}
        >
          Rejected
        </span>
      </div>
      <p className="mt-10 max-w-md text-xl font-light leading-relaxed text-on-surface-variant">
        This page slipped off the press. The link may be old or mistyped. Everything else is
        still running.
      </p>
      <div className="mt-10 flex flex-col gap-3 sm:flex-row sm:flex-wrap">
        <Link
          href="/"
          className="ink-fill inline-flex min-h-15 items-center gap-3.5 bg-brand px-8 font-headline text-sm font-bold uppercase tracking-[0.14em] text-white"
        >
          Back to home
          <ArrowRight className="ink-arrow" />
        </Link>
        <Link
          href="/quote"
          className="ink-fill inline-flex min-h-15 items-center border border-outline-variant px-7 font-headline text-sm font-bold uppercase tracking-[0.14em] [--ink-flood:var(--on-surface)] [--ink-flood-fg:var(--bg)]"
        >
          Get a quote
        </Link>
        <Link
          href="/portfolio"
          className="link-draw inline-flex min-h-15 w-fit items-center px-3 font-headline text-sm font-bold uppercase tracking-[0.14em]"
        >
          See our work
        </Link>
      </div>
    </main>
  );
}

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
      <RegistrationMark className="animate-spin-slow absolute right-8 top-32 h-16 w-16 text-on-surface-variant" />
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

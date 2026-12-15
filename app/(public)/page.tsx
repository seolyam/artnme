import type { Metadata } from "next";
import Link from "next/link";

import { Hero } from "@/components/landing/Hero";
import { DesignCarousel } from "@/components/landing/DesignCarousel";
import { Marquee } from "@/components/motion/marquee";
import { LineReveal } from "@/components/motion/line-reveal";
import { Reveal, Stagger, StaggerItem } from "@/components/motion/reveal";
import { TheRun } from "@/components/landing/TheRun";
import { ArrowRight } from "@/components/motion/icons";
import { StudioGuideButton } from "@/components/customizer/StudioGuide";
import { getShowcaseImages } from "@/lib/cloudinary";
import { SITE } from "@/lib/site";
import { localBusinessJsonLd } from "@/lib/seo";

const SERVICES = [
  {
    code: "DTF",
    title: "T-shirts",
    body: "Direct-to-film transfers on cotton and blends. Full color, no minimums, wash-tested.",
    product: "T-Shirt",
  },
  {
    code: "Sublimation",
    title: "Jerseys",
    body: "Edge-to-edge sublimated jerseys and polos for teams, schools and reunions. Names and numbers included.",
    product: "Jersey Set",
  },
  {
    code: "Souvenirs",
    title: "Mugs & merch",
    body: "Ceramic mugs, lanyards, pins and giveaways that survive the dishwasher and the after-party.",
    product: "Mug",
  },
  {
    code: "Large format",
    title: "Tarpaulins",
    body: "Birthday banners, storefront signage and event backdrops, cut to size and ready to hang.",
    product: "Tarpaulin",
  },
];

const WHY = [
  {
    title: "Fast turnaround",
    body: "An in-house workflow tuned for speed, without cutting corners on a single droplet.",
    icon: <path d="M13 2L4 14h7l-1 8 9-12h-7z" />,
  },
  {
    title: "Quality ink",
    body: "Industrial-grade CMYK that resists fading. Your colors stay as loud as the day they printed.",
    icon: (
      <>
        <circle cx="9" cy="10" r="5" />
        <circle cx="15" cy="10" r="5" />
        <circle cx="12" cy="15" r="5" />
      </>
    ),
  },
  {
    title: "Family business",
    body: "Personal service from people who live here, with professional-grade digital results.",
    icon: <path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" />,
  },
];

/** Up to ten random showcase pieces, preferring t-shirt work. */
function pickShowcase(images: Awaited<ReturnType<typeof getShowcaseImages>>) {
  const tshirts = images.filter(
    (image) => image.category.includes("T-SHIRT") || image.category.includes("TSHIRT"),
  );
  const pool = tshirts.length > 0 ? tshirts : images;
  return [...pool].sort(() => Math.random() - 0.5).slice(0, 10);
}

function Eyebrow({ children }: { children: React.ReactNode }) {
  return <p className="spec mb-4 text-accent-ink">{children}</p>;
}

const sectionTitle =
  "font-headline text-[clamp(2.75rem,6vw,5.5rem)] font-bold uppercase leading-[0.9] tracking-[-0.045em]";

export const metadata: Metadata = {
  alternates: { canonical: "/" },
};

// Re-read Cloudinary hourly so new showcase uploads appear without a redeploy.
export const revalidate = 3600;

export default async function Home() {
  const shuffled = pickShowcase(await getShowcaseImages());

  return (
    <main>
      {/* The shop's address, phone, map pin and hours for Google's business listing (lib/seo.ts). */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(localBusinessJsonLd()).replace(/</g, "\\u003c") }}
      />
      <Hero />

      <div className="-mx-5 -rotate-[1.2deg] border-y-2 border-background bg-brand py-4 font-headline text-2xl font-bold uppercase text-white md:text-3xl">
        <Marquee
          items={["DTF T-shirts", "Sublimation jerseys", "Mugs", "Tarpaulins", "Lanyards", "Pins", "Souvenirs"]}
        />
      </div>

      <TheRun />

      {/* What we print: an index of the four presses, each row opens a quote for that product */}
      <section className="mx-auto max-w-[1360px] px-4 pb-28 pt-24 md:px-6">
        <div className="mb-14 flex flex-wrap items-end justify-between gap-6">
          <div>
            <Eyebrow>What we print</Eyebrow>
            <LineReveal
              as="h2"
              inView
              className={sectionTitle}
              lines={[{ text: "Four presses." }, { text: "Zero excuses." }]}
            />
          </div>
          <p className="max-w-sm leading-relaxed text-on-surface-variant">
            Every job is proofed before it&apos;s printed. Pick a substrate to
            start a quote, or bring something stranger. We like a challenge.
          </p>
        </div>

        <ul className="border-t border-outline-variant/50">
          {SERVICES.map((s) => (
            <li key={s.title} className="border-b border-outline-variant/50">
              <Link
                href={`/quote?product=${encodeURIComponent(s.product)}`}
                className="group relative isolate grid items-center gap-x-8 gap-y-3 overflow-hidden px-2 py-8 transition-colors duration-300 hover:text-white md:grid-cols-[10rem_1fr_1.1fr_auto] md:py-10"
              >
                <span
                  aria-hidden
                  className="absolute inset-0 -z-10 origin-bottom scale-y-0 bg-brand transition-transform duration-500 ease-[var(--ease-press)] group-hover:scale-y-100"
                />
                <span className="spec text-accent-ink transition-colors group-hover:text-white">{s.code}</span>
                <h3 className="font-headline text-[clamp(2.25rem,4.5vw,4rem)] font-bold uppercase leading-[0.9] tracking-[-0.04em]">
                  {s.title}
                </h3>
                <p className="max-w-md text-[15px] leading-relaxed text-on-surface-variant transition-colors group-hover:text-white/90">
                  {s.body}
                </p>
                <span className="spec inline-flex items-center gap-2 text-accent-ink transition-colors group-hover:text-white">
                  Quote
                  <ArrowRight className="h-4 w-4 transition-transform duration-300 group-hover:translate-x-1.5" />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      {/* Showcase */}
      <section className="border-y border-outline-variant/30 bg-surface-container-lowest py-28">
        <div className="mx-auto max-w-[1360px] px-4 md:px-6">
          <div className="mb-4 flex flex-wrap items-end justify-between gap-6">
            <div>
              <Reveal>
                <Eyebrow>Fresh off the press</Eyebrow>
              </Reveal>
              <LineReveal as="h2" inView className={sectionTitle} lines={[{ text: "Design showcase" }]} />
            </div>
          </div>
          <Reveal delay={0.1}>
            <DesignCarousel images={shuffled} />
          </Reveal>
          <div className="mt-7 flex justify-end">
            <Link
              href="/portfolio"
              className="link-draw font-headline text-sm font-bold uppercase tracking-[0.14em]"
            >
              See the full archive →
            </Link>
          </div>
        </div>
      </section>

      {/* Why us: an inverted printed sheet */}
      <section className="relative overflow-hidden bg-sheet text-sheet-foreground">
        <span aria-hidden className="absolute left-0 top-0 h-0 w-0 border-r-[160px] border-t-[160px] border-r-transparent border-t-brand" />
        <span aria-hidden className="absolute bottom-0 right-0 h-0 w-0 border-b-[110px] border-l-[110px] border-b-sheet-foreground border-l-transparent" />
        <div className="relative mx-auto flex max-w-[1360px] flex-wrap gap-16 px-4 py-36 md:px-6">
          <div className="flex-[1_1_360px]">
            <Reveal>
              <p className="spec mb-4 text-sheet-accent">Why Art &apos;n Me</p>
            </Reveal>
            <LineReveal
              as="h2"
              inView
              className="font-headline text-[clamp(2.75rem,5.5vw,5rem)] font-bold uppercase leading-[0.92] tracking-[-0.045em]"
              lines={[{ text: "Rooted in Silay." }, { text: "Printed like" }, { text: "it's family." }]}
            />
          </div>
          <Stagger className="grid flex-[2_1_560px] gap-10 sm:grid-cols-3" stagger={0.12}>
            {WHY.map((w) => (
              <StaggerItem key={w.title}>
                <svg
                  aria-hidden
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  className="h-9 w-9 text-sheet-accent"
                >
                  {w.icon}
                </svg>
                <h3 className="mb-2.5 mt-5 font-headline text-2xl font-bold uppercase">{w.title}</h3>
                <p className="text-[15px] leading-relaxed text-sheet-muted">{w.body}</p>
              </StaggerItem>
            ))}
          </Stagger>
        </div>
      </section>

      {/* 3D Studio teaser */}
      <section className="mx-auto flex max-w-[1360px] flex-wrap items-center gap-16 px-4 py-36 md:px-6">
        <Reveal className="relative flex h-[460px] min-w-0 flex-[1_1_420px] items-center justify-center overflow-hidden bg-surface-container-low">
          <div
            aria-hidden
            className="absolute inset-0 bg-[linear-gradient(var(--surface-high)_1px,transparent_1px),linear-gradient(90deg,var(--surface-high)_1px,transparent_1px)] [background-size:40px_40px]"
          />
          <svg role="img" aria-label="T-shirt preview" viewBox="0 0 200 200" className="animate-slow-turn relative h-72 w-72">
            <path
              d="M70 20 L40 32 L14 62 L36 82 L50 70 L50 182 L150 182 L150 70 L164 82 L186 62 L160 32 L130 20 Q100 44 70 20 Z"
              fill="#f4f1ec"
              stroke="#0a0a0a"
              strokeWidth="2"
            />
            <rect x="78" y="70" width="44" height="44" fill="#e31e24" />
            <path d="M78 114 L122 70 L122 114 Z" fill="#161514" />
          </svg>
          <span className="spec absolute left-5 top-5 text-[13px] text-on-surface-variant">Live preview · 360°</span>
        </Reveal>
        <div className="min-w-0 flex-[1_1_420px]">
          <Reveal>
            <Eyebrow>3D Studio</Eyebrow>
          </Reveal>
          <LineReveal
            as="h2"
            inView
            className="mb-6 font-headline text-[clamp(2.5rem,5vw,4.5rem)] font-bold uppercase leading-[0.92] tracking-[-0.045em]"
            lines={[{ text: "See it on the shirt" }, { text: "before it hits" }, { text: "the press." }]}
          />
          <Reveal delay={0.2}>
            <p className="mb-9 max-w-[480px] text-lg leading-relaxed text-on-surface-variant">
              Pick a blank, drop in your logo, add text and spin it 360°. Download a
              four-angle mockup, then send it straight to a quote.
            </p>
            <div className="flex flex-wrap gap-3.5">
              <Link
                href="/customizer"
                className="ink-fill inline-flex min-h-15 items-center gap-3.5 bg-brand px-8 font-headline text-[15px] font-bold uppercase tracking-[0.14em] text-white"
              >
                Open the 3D Studio
                <ArrowRight className="ink-arrow" />
              </Link>
              <StudioGuideButton className="ink-fill hover:border-outline-variant hover:bg-transparent [--ink-flood:var(--on-surface)] [--ink-flood-fg:var(--bg)] [&:hover_.spec]:text-current" />
            </div>
          </Reveal>
        </div>
      </section>

      {/* CTA */}
      <section className="relative overflow-hidden bg-brand text-white">
        <div
          aria-hidden
          className="halftone absolute inset-0 [--dot:rgba(0,0,0,0.25)] [mask-image:linear-gradient(90deg,transparent,#000)]"
        />
        <div className="relative mx-auto flex max-w-[1360px] flex-wrap items-end justify-between gap-10 px-4 py-36 md:px-6">
          <LineReveal
            as="h2"
            inView
            className="max-w-[900px] font-headline text-[clamp(3.25rem,8vw,8rem)] font-bold uppercase leading-[0.86] tracking-[-0.055em]"
            lines={[{ text: "Your job" }, { text: "is next." }]}
          />
          <Reveal delay={0.25} className="flex w-full min-w-0 flex-col gap-3 sm:w-auto sm:min-w-72">
            <Link
              href="/quote"
              className="ink-fill flex min-h-16 items-center justify-between bg-[#131313] px-7 font-headline text-[15px] font-bold uppercase tracking-[0.14em] text-white"
            >
              Get a quote
              <ArrowRight className="ink-arrow" />
            </Link>
            <a
              href={SITE.facebookHref}
              target="_blank"
              rel="noopener noreferrer"
              className="ink-fill flex min-h-16 items-center justify-between border-2 border-white px-7 font-headline text-[15px] font-bold uppercase tracking-[0.14em] [--ink-flood:#fff] [--ink-flood-fg:#b31218]"
            >
              Message on Facebook <span aria-hidden>↗</span>
            </a>
          </Reveal>
        </div>
      </section>
    </main>
  );
}

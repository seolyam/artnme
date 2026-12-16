"use client";

import { AnimatePresence, motion } from "framer-motion";
import { CloudImage } from "@/components/ui/cloud-image";
import { PORTFOLIO_TITLES } from "@/lib/portfolio-titles";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { EASE_PRESS } from "@/components/motion/reveal";
import { ArrowRight } from "@/components/motion/icons";
import { cn } from "@/lib/utils";

const ALL_CATEGORY = "All";
const PAGE_SIZE = 9;

// Varying tile heights give the masonry its rhythm.

type GalleryImage = {
  publicId: string;
  category: string;
  subcategory?: string;
};

type PortfolioGalleryProps = {
  images: GalleryImage[];
};

function toImageLabel(image: GalleryImage) {
  const override = PORTFOLIO_TITLES[image.publicId];
  if (override) return override.toUpperCase();
  const filename = image.publicId.split("/").pop() ?? image.publicId;

  const base = filename.replace(/\.[a-z0-9]+$/i, "");
  // Cloudinary appends a random 6-character suffix, e.g. _hwpjf4 or _ybijjt. Strip it when it
  // has a digit, or when the name before it has no lowercase (BACK_TO_THE_60S_ybijjt).
  const suffix = base.match(/_([a-z0-9]{6})$/);
  const stem = suffix ? base.slice(0, -7) : base;
  const isSuffix = !!suffix && (/\d/.test(suffix[1]) || /[A-Z]/.test(stem) || /[^a-z]/.test(stem));

  const words = (isSuffix ? stem : base)
    .split(/[-_\s]+/)
    // Drop export-tool tags and hash/UUID chunks that mean nothing to visitors.
    .filter(
      (w) =>
        w &&
        !/^photoroom$/i.test(w) &&
        // A year (BATCH_1994) stays; other digit-bearing hex runs are hash chunks.
        (/^(19|20)\d\d$/.test(w) || !(/\d/.test(w) && /^[0-9a-f]{4,}$/i.test(w))),
    );

  const label = words.join(" ").trim();
  // A label with no letters ("10 3") says nothing; fall back to the folder name.
  return (label.length >= 2 && /[a-z]/i.test(label) ? label : image.subcategory ?? image.category).toUpperCase();
}

const pad = (n: number) => String(n).padStart(2, "0");


export function PortfolioGallery({ images }: PortfolioGalleryProps) {
  const [activeCategory, setActiveCategory] = useState(ALL_CATEGORY);
  const [activeSubcategory, setActiveSubcategory] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const image of images) {
      counts.set(image.category, (counts.get(image.category) ?? 0) + 1);
    }
    return [
      { name: ALL_CATEGORY, count: images.length },
      ...Array.from(counts, ([name, count]) => ({ name, count })).sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    ];
  }, [images]);

  const subcategories = useMemo(() => {
    if (activeCategory === ALL_CATEGORY) return [];
    const unique = new Set(
      images
        .filter((img) => img.category === activeCategory && img.subcategory)
        .map((img) => img.subcategory as string),
    );
    return Array.from(unique).sort((a, b) => a.localeCompare(b));
  }, [images, activeCategory]);

  const filteredImages = useMemo(() => {
    if (activeCategory === ALL_CATEGORY) return images;
    return images.filter(
      (image) =>
        image.category === activeCategory &&
        (!activeSubcategory || image.subcategory === activeSubcategory),
    );
  }, [activeCategory, activeSubcategory, images]);

  const visibleImages = filteredImages.slice(0, visibleCount);

  const selectCategory = (category: string) => {
    setActiveCategory(category);
    setActiveSubcategory(null);
    setVisibleCount(PAGE_SIZE);
  };

  const selectSubcategory = (subcategory: string | null) => {
    setActiveSubcategory(subcategory);
    setVisibleCount(PAGE_SIZE);
  };

  return (
    <>
      {/* Filter bar */}
      <div className="sticky top-0 z-30 border-y border-outline-variant/30 bg-background/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1360px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 md:px-6 md:py-3.5">
          {/* One row that scrolls sideways on phones, so the bar never eats the screen */}
          <div
            role="group"
            aria-label="Filter by process"
            className="-mx-4 flex w-[calc(100%+2rem)] gap-2 overflow-x-auto px-4 [mask-image:linear-gradient(90deg,#000_85%,transparent)] [scrollbar-width:none] md:mx-0 md:w-auto md:flex-wrap md:overflow-visible md:px-0 md:[mask-image:none]"
          >
            {categories.map((category) => {
              const active = activeCategory === category.name;
              return (
                <button
                  key={category.name}
                  type="button"
                  aria-pressed={active}
                  onClick={() => selectCategory(category.name)}
                  className={cn(
                    "relative min-h-11 shrink-0 border px-5 font-headline text-xs font-bold uppercase tracking-[0.14em] transition-colors",
                    active
                      ? "border-brand text-white"
                      : "ink-fill border-outline-variant/60 text-on-surface [--ink-flood:var(--on-surface)] [--ink-flood-fg:var(--bg)] [&:hover_.spec]:text-current",
                  )}
                >
                  {active && (
                    <motion.span
                      layoutId="gallery-filter"
                      className="absolute inset-0 bg-brand"
                      transition={{ type: "spring", stiffness: 420, damping: 36 }}
                    />
                  )}
                  <span className="relative">
                    {category.name}
                    <span className={cn("spec ml-2 text-[13px]", active ? "text-white" : "text-on-surface-variant")}>
                      {pad(category.count)}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          <span className="spec hidden text-on-surface-variant sm:inline" aria-live="polite">
            Showing {pad(visibleImages.length)} of {pad(filteredImages.length)}
          </span>
        </div>

        <AnimatePresence initial={false}>
          {subcategories.length > 0 && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.35, ease: EASE_PRESS }}
              className="overflow-hidden border-t border-outline-variant/20"
            >
              <div
                role="group"
                aria-label={`Filter ${activeCategory}`}
                className="mx-auto flex max-w-[1360px] gap-2 overflow-x-auto px-4 py-3 [scrollbar-width:none] md:flex-wrap md:px-6"
              >
                {[null, ...subcategories].map((sub) => {
                  const active = activeSubcategory === sub;
                  return (
                    <button
                      key={sub ?? "all"}
                      type="button"
                      aria-pressed={active}
                      onClick={() => selectSubcategory(sub)}
                      className={cn(
                        "spec min-h-9 shrink-0 px-3.5 text-[13px] transition-colors",
                        active
                          ? "bg-surface-container-high text-accent-ink"
                          : "text-on-surface-variant hover:text-on-surface",
                      )}
                    >
                      {sub ?? `All ${activeCategory}`}
                    </button>
                  );
                })}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <section className="mx-auto max-w-[1360px] px-4 pb-32 pt-10 md:px-6">
        {filteredImages.length === 0 ? (
          <div className="halftone flex min-h-80 flex-col items-center justify-center gap-3 bg-surface-container-low p-10 text-center [--dot:var(--outline-variant)]">
            <p className="bg-background px-4 py-2 font-headline text-2xl font-bold uppercase">
              No showcase images found
            </p>
            <p className="spec bg-background px-3 py-2 text-on-surface-variant">
              Add images to the Cloudinary folder showcase/ to fill this gallery
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
            <AnimatePresence mode="popLayout" initial={false}>
              {visibleImages.map((image, index) => (
                <motion.button
                  key={image.publicId}
                  type="button"
                  onClick={() => setOpenIndex(index)}
                  // Each print peels in from its top-right corner, like a transfer film lifting off.
                  // A CSS animation (not a JS initial state), so the first tiles paint with the
                  // HTML instead of waiting for hydration; the first one is the phone's LCP image.
                  style={{ "--peel-delay": `${(index % PAGE_SIZE) * 0.05}s` } as React.CSSProperties}
                  exit={{ opacity: 0, scale: 0.96 }}
                  transition={{ duration: 0.3, ease: EASE_PRESS }}
                  className="peel-in group relative block w-full min-w-0 cursor-zoom-in bg-[#f4f1ec] p-2.5 text-left text-[#161514] shadow-[0_18px_40px_rgba(0,0,0,0.3)] transition-transform duration-500 ease-[var(--ease-press)] hover:-translate-y-1.5"
                >
                  {/* Each piece is shown as a proof sheet: the print, then the job line under it. */}
                  <span className="relative block aspect-[4/5] overflow-hidden bg-[#e5dfdb]">
                    <CloudImage
                      src={image.publicId}
                      alt={`${image.category} ${toImageLabel(image)}`}
                      width={700}
                      height={875}
                      sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 33vw"
                      maxWidth={640}
                      cloudQuality="auto:eco"
                      preload={index === 0}
                      loading={index === 0 ? undefined : "lazy"}
                      className="h-full w-full object-cover transition-transform duration-[900ms] ease-[var(--ease-press)] group-hover:scale-[1.05]"
                    />
                    {/* Hover: the proof gets its stamp, the shop's motion verb */}
                    <span
                      aria-hidden
                      className="stamp absolute bottom-5 left-4 bg-[#f4f1ec]/85 text-sm text-[#c8161c] opacity-0 group-hover:stamp-land group-hover:opacity-100 group-focus-visible:stamp-land group-focus-visible:opacity-100"
                      style={{ "--stamp-rot": index % 2 ? "6deg" : "-8deg" } as React.CSSProperties}
                    >
                      Printed
                    </span>
                  </span>
                  <span className="sr-only">Open </span>
                  <span className="flex flex-col gap-1 px-1.5 pb-1.5 pt-3">
                    <span className="spec flex justify-between gap-3 text-[11px] text-[#4c4542]">
                      <span className="shrink-0 whitespace-nowrap">Proof {pad(index + 1)}</span>
                      <span className="truncate">
                        {/* The garment goes in this line, unless it already is the title */}
                        {image.subcategory && toImageLabel(image) !== image.subcategory.toUpperCase()
                          ? `${image.category} · ${image.subcategory}`
                          : image.category}
                      </span>
                    </span>
                    <span className="font-headline text-lg font-bold uppercase leading-tight tracking-tight">
                      {toImageLabel(image)}
                    </span>
                  </span>
                </motion.button>
              ))}
            </AnimatePresence>
          </div>
        )}

        {filteredImages.length > visibleCount && (
          <div className="mt-12 flex justify-center">
            <button
              type="button"
              onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
              className="ink-fill min-h-14 border border-outline-variant px-9 font-headline text-sm font-bold uppercase tracking-[0.14em] [--ink-flood:#e31e24] [--ink-flood-fg:#fff]"
            >
              Load more work
            </button>
          </div>
        )}
      </section>

      <Lightbox
        images={visibleImages}
        index={openIndex}
        onChange={setOpenIndex}
      />
    </>
  );
}

function Lightbox({
  images,
  index,
  onChange,
}: {
  images: GalleryImage[];
  index: number | null;
  onChange: (index: number | null) => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  // False on the server, true in the browser — gates the body portal.
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
  const open = index !== null && images[index] !== undefined;
  const count = images.length;

  const step = useCallback(
    (dir: number) => {
      if (index === null) return;
      onChange((index + dir + count) % count);
    },
    [index, count, onChange],
  );

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    document.body.style.overflow = "hidden";

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onChange(null);
      if (e.key === "ArrowRight") step(1);
      if (e.key === "ArrowLeft") step(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
      previouslyFocused?.focus();
    };
  }, [open, onChange, step]);

  const image = open ? images[index] : null;

  if (!mounted) return null;

  // Portaled so the page-transition transform never traps `position: fixed`.
  return createPortal(
    <AnimatePresence>
      {image && index !== null && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label={toImageLabel(image)}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.25 }}
          className="fixed inset-0 z-[70] flex flex-col bg-black/95 text-white"
        >
          <div className="flex items-center justify-between gap-4 px-4 py-4 md:px-6">
            <span className="spec text-white/75">
              {pad(index + 1)} / {pad(count)} · {image.category}
            </span>
            <button
              ref={closeRef}
              type="button"
              onClick={() => onChange(null)}
              aria-label="Close"
              className="flex h-12 w-12 items-center justify-center border border-white/30 transition-colors hover:border-brand hover:bg-brand"
            >
              <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} className="h-5 w-5">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>

          <div className="flex min-h-0 flex-1 items-center justify-center gap-3 px-3 md:gap-4 md:px-6">
            <button
              type="button"
              onClick={() => step(-1)}
              aria-label="Previous piece"
              className="hidden h-14 w-14 shrink-0 items-center justify-center border border-white/30 transition-colors hover:border-brand hover:bg-brand sm:flex"
            >
              <ArrowRight className="rotate-180" />
            </button>
            <div className="relative h-full max-h-[75vh] w-full max-w-5xl">
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={image.publicId}
                  initial={{ opacity: 0, scale: 0.94 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.98 }}
                  transition={{ duration: 0.35, ease: EASE_PRESS }}
                  className="absolute inset-0"
                >
                  <CloudImage
                    src={image.publicId}
                    alt={`${image.category} ${toImageLabel(image)}`}
                    width={1600}
                    height={1600}
                    sizes="90vw"
                    className="h-full w-full object-contain"
                  />
                </motion.div>
              </AnimatePresence>
            </div>
            <button
              type="button"
              onClick={() => step(1)}
              aria-label="Next piece"
              className="hidden h-14 w-14 shrink-0 items-center justify-center border border-white/30 transition-colors hover:border-brand hover:bg-brand sm:flex"
            >
              <ArrowRight />
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-5 md:px-6">
            <div className="flex gap-2 sm:hidden">
              <button type="button" onClick={() => step(-1)} aria-label="Previous piece" className="flex h-12 w-12 items-center justify-center border border-white/30">
                <ArrowRight className="rotate-180" />
              </button>
              <button type="button" onClick={() => step(1)} aria-label="Next piece" className="flex h-12 w-12 items-center justify-center border border-white/30">
                <ArrowRight />
              </button>
            </div>
            <p className="font-headline text-2xl font-bold uppercase tracking-tight md:text-3xl">
              {toImageLabel(image)}
            </p>
            <Link
              href="/quote"
              className="ink-fill inline-flex min-h-12 items-center gap-3 bg-brand px-6 font-headline text-xs font-bold uppercase tracking-[0.14em] text-white"
            >
              Order something like this
              <ArrowRight className="ink-arrow h-4 w-4" />
            </Link>
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { toast } from "sonner";
import { CustomizerProvider, useCustomizer } from "@/components/customizer/CustomizerProvider";
import dynamic from "next/dynamic";
import type { ViewSide } from "@/components/customizer/Scene";
import { SwatchChip } from "@/components/customizer/SwatchChip";
import { FileDropZone } from "@/components/customizer/FileDropZone";
import { LayerList } from "@/components/customizer/LayerList";
import { LayerEditor } from "@/components/customizer/LayerEditor";
import { TextAdder } from "@/components/customizer/TextAdder";
import { TemplatePicker } from "@/components/customizer/TemplatePicker";
import { StudioGuidePrompt } from "@/components/customizer/StudioGuide";
import { PRINT_COLORS } from "@/components/customizer/SwatchChip";
import { clearMockupForQuote, saveMockupForQuote } from "@/lib/customizer/handoff";
import { Toaster } from "@/components/ui/sonner";
import { cn } from "@/lib/utils";
import { EASE_PRESS } from "@/components/motion/reveal";
import { ArrowRight, RegistrationMark } from "@/components/motion/icons";
import studioBlank from "@/components/customizer/studio-blank.webp";

// three.js, react-three-fiber and drei are most of this page's JavaScript.
// Loading them in their own chunk, client-side only, lets the step panel
// render and respond while the 3D preview downloads.
const Scene = dynamic(() => import("@/components/customizer/Scene").then((m) => m.Scene), { ssr: false });

const STEPS = [
  { id: 1, label: "Color" },
  { id: 2, label: "Design" },
  { id: 3, label: "Review" },
] as const;

type Step = (typeof STEPS)[number]["id"];

const HOW_IT_WORKS = [
  { title: "Pick a blank", body: "Choose one of our stock shirt colors." },
  { title: "Add your design", body: "Use a ready-made design, upload your logo, or type text." },
  {
    title: "Review & send",
    body: "Download a 4-angle mockup, or send it to us with your quote request.",
  },
];

const stepMotion = {
  initial: { opacity: 0, x: 24 },
  animate: { opacity: 1, x: 0 },
  exit: { opacity: 0, x: -24 },
  transition: { duration: 0.35, ease: EASE_PRESS },
};

const primaryButton =
  "ink-fill flex w-full min-h-15 items-center justify-center gap-3 bg-brand font-headline text-sm font-bold uppercase tracking-[0.16em] text-white";

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <h4 className="spec text-accent-ink">{children}</h4>;
}

function ConfigPanel() {
  const { shirtColor, setShirtColor, assets, addImageAssets, clearDraft, threeRef } =
    useCustomizer();
  const [exporting, setExporting] = useState(false);
  const [sending, setSending] = useState(false);
  const router = useRouter();

  // Render the 4-angle mockup and hand it to the quote form, instead of asking
  // customers to download it and attach it themselves.
  const handleSendToQuote = async () => {
    if (sending) return;
    setSending(true);
    clearMockupForQuote();
    try {
      const { renderMultiViewPng } = await import("@/lib/customizer/export");
      const png = await renderMultiViewPng(threeRef.current);
      if (png) saveMockupForQuote(png);
    } catch {
      // The quote form still lets them attach a file by hand.
    }
    router.push("/quote?product=T-Shirt&from=studio");
  };
  const [step, setStep] = useState<Step>(1);

  const activeColor =
    PRINT_COLORS.find((c) => c.hex.toLowerCase() === shirtColor.toLowerCase()) ??
    null;

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const { exportMultiViewPng } = await import("@/lib/customizer/export");
      const ok = await exportMultiViewPng(
        threeRef.current,
        "artnme-shirt-design.png",
      );
      if (ok) {
        toast.success("Design exported — 4-angle mockup downloaded.");
      } else {
        toast.error("Could not export — try again once the preview finishes loading.");
      }
    } catch {
      toast.error("Export failed unexpectedly.");
    } finally {
      setExporting(false);
    }
  };

  const handleStartOver = () => {
    if (confirm("Are you sure you want to start over? This will clear your design.")) {
      clearDraft();
      setStep(1);
      toast.success("Draft cleared — starting fresh.");
    }
  };

  const placements = Array.from(new Set(assets.map((a) => a.placement)));

  return (
    <aside aria-label="Design wizard" className="flex h-full flex-col bg-surface-container-low">
      <header className="border-b border-outline-variant/30 px-6 pt-6 lg:px-8">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-headline text-2xl font-bold uppercase leading-none tracking-tight text-on-surface">
            Design <span className="text-brand">wizard</span>
          </h2>
          {(assets.length > 0 || shirtColor !== "#FFFFFF") && (
            <button
              type="button"
              onClick={handleStartOver}
              title="Clear saved draft and start over"
              className="flex min-h-10 shrink-0 items-center gap-1.5 border border-outline-variant/60 px-3.5 font-headline text-[13px] font-bold uppercase tracking-[0.14em] text-on-surface-variant transition-colors hover:border-brand hover:text-brand"
            >
              <span className="material-symbols-outlined text-base">restart_alt</span>
              Start over
            </button>
          )}
        </div>

        <ol className="mt-6 grid grid-cols-3 gap-1">
          {STEPS.map((t) => {
            const active = step === t.id;
            return (
              <li key={t.id}>
                <button
                  type="button"
                  onClick={() => setStep(t.id)}
                  aria-current={active ? "step" : undefined}
                  className={cn(
                    "group relative flex min-h-14 w-full flex-col items-start justify-center gap-0.5 px-3 text-left transition-colors",
                    active
                      ? "bg-surface-container-high hover:bg-surface-container-highest"
                      : "bg-surface-container hover:bg-surface-container-high",
                  )}
                >
                  {!active && (
                    <span
                      aria-hidden
                      className="absolute inset-x-0 bottom-0 h-[3px] origin-left scale-x-0 bg-brand transition-transform duration-300 ease-out group-hover:scale-x-100"
                    />
                  )}
                  <span className="spec text-xs text-on-surface-variant">0{t.id}</span>
                  <span className="font-headline text-xs font-bold uppercase tracking-[0.12em] text-on-surface">
                    {t.label}
                  </span>
                  {active && (
                    <motion.span
                      layoutId="wizard-step"
                      className="absolute inset-x-0 bottom-0 h-[3px] bg-brand"
                      transition={{ type: "spring", stiffness: 420, damping: 36 }}
                    />
                  )}
                </button>
              </li>
            );
          })}
        </ol>
      </header>

      <div className="flex-1 overflow-y-auto overflow-x-hidden px-6 py-8 lg:px-8">
        <AnimatePresence mode="wait" initial={false}>
          {step === 1 && (
            <motion.div key="step-1" {...stepMotion}>
              <h3 className="mb-2 font-headline text-xl font-bold uppercase text-on-surface">
                Pick a blank
              </h3>
              <p className="mb-8 text-sm text-on-surface-variant">
                Premium cotton blanks in our stock colors.
              </p>
              <section className="mb-10 space-y-4">
                <div className="flex items-center justify-between">
                  <SectionLabel>Active color</SectionLabel>
                  <span className="spec text-on-surface-variant">
                    {activeColor?.name ?? "Custom"}
                  </span>
                </div>
                <SwatchChip selected={shirtColor} onSelect={setShirtColor} />
              </section>
              <button type="button" onClick={() => setStep(2)} className={primaryButton}>
                Next: add your design
                <ArrowRight className="ink-arrow" />
              </button>
              <button
                type="button"
                onClick={() => setStep(2)}
                className="mt-4 flex min-h-12 w-full items-center justify-center text-sm font-semibold text-on-surface-variant underline underline-offset-4 transition-colors hover:text-brand"
              >
                No design yet? Use a ready-made one
              </button>
              <section aria-labelledby="studio-how" className="mt-12 border-t border-outline-variant/30 pt-8">
                <h4 id="studio-how" className="spec mb-5 text-xs text-on-surface-variant">
                  How the studio works
                </h4>
                <ol className="border-t border-outline-variant/30">
                  {HOW_IT_WORKS.map((row, i) => (
                    <li key={row.title} className="flex gap-4 border-b border-outline-variant/30 py-4">
                      <span className={cn("spec pt-0.5 text-xs", i === 0 ? "text-accent-ink" : "text-on-surface-variant")}>
                        0{i + 1}
                      </span>
                      <span>
                        <span className="block font-headline text-sm font-bold uppercase tracking-[0.08em] text-on-surface">
                          {row.title}
                        </span>
                        <span className="text-sm text-on-surface-variant">{row.body}</span>
                      </span>
                    </li>
                  ))}
                </ol>
              </section>
            </motion.div>
          )}

          {step === 2 && (
            <motion.div key="step-2" {...stepMotion}>
              <h3 className="mb-2 font-headline text-xl font-bold uppercase text-on-surface">
                Add your design
              </h3>
              <p className="mb-8 text-sm text-on-surface-variant">
                Start from a ready-made design, or upload a logo and type custom
                text. Once added, click the print on the shirt to position it.
              </p>

              <section data-studio-templates className="mb-8 space-y-4">
                <div className="flex items-baseline justify-between gap-3">
                  <SectionLabel>Ready-made designs</SectionLabel>
                  <span className="spec text-on-surface-variant">Optional</span>
                </div>
                <p className="text-sm text-on-surface-variant">
                  The easy way: pick one, type your names, and it goes on the
                  shirt. Have your own design? Skip this and upload it below.
                </p>
                <TemplatePicker />
              </section>

              <section className="mb-8 space-y-4 border-t border-outline-variant/30 pt-8">
                <SectionLabel>Upload artwork</SectionLabel>
                <FileDropZone onFilesSelected={addImageAssets} />
              </section>

              <section className="mb-8 space-y-4 border-t border-outline-variant/30 pt-8">
                <SectionLabel>Add text</SectionLabel>
                <TextAdder />
              </section>

              <section className="mb-8 space-y-4 border-t border-outline-variant/30 pt-8">
                <SectionLabel>Placement &amp; layers</SectionLabel>
                <LayerEditor />
              </section>

              <section className="mb-10 space-y-4 border-t border-outline-variant/30 pt-8">
                <div className="flex items-center justify-between">
                  <SectionLabel>Your layers</SectionLabel>
                  <span className="spec text-on-surface-variant">
                    {String(assets.length).padStart(2, "0")}{" "}
                    {assets.length === 1 ? "item" : "items"}
                  </span>
                </div>
                <LayerList />
              </section>

              <button type="button" onClick={() => setStep(3)} className={primaryButton}>
                Next: review &amp; export
                <ArrowRight className="ink-arrow" />
              </button>
            </motion.div>
          )}

          {step === 3 && (
            <motion.div key="step-3" {...stepMotion}>
              <h3 className="mb-2 font-headline text-xl font-bold uppercase text-on-surface">
                Review &amp; send
              </h3>
              <p className="mb-8 text-sm text-on-surface-variant">
                Spin the shirt to check every side. Download the mockup, then send
                it to us for a quote.
              </p>
              <dl className="mb-8 grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 border border-outline-variant/40 bg-surface-container-lowest p-5 text-sm">
                <dt className="spec text-[13px] text-on-surface-variant">Blank</dt>
                <dd>{activeColor?.name ?? "Custom"} cotton tee</dd>
                <dt className="spec text-[13px] text-on-surface-variant">Prints</dt>
                <dd>
                  {assets.length} {assets.length === 1 ? "layer" : "layers"}
                  {placements.length > 0 && ` · ${placements.join(" + ")}`}
                </dd>
              </dl>
              <div className="flex items-center gap-4 border-2 border-dashed border-outline-variant/50 p-5">
                <span className="material-symbols-outlined text-3xl text-brand">360</span>
                <p className="text-sm text-on-surface-variant">
                  Drag the shirt to look around before you export.
                </p>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <AnimatePresence>
        {step === 3 && (
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 24 }}
            transition={{ duration: 0.4, ease: EASE_PRESS }}
            className="space-y-3 border-t border-outline-variant/30 bg-surface-container-lowest p-6 lg:p-8"
          >
            <button
              type="button"
              onClick={handleExport}
              disabled={exporting}
              className="flex min-h-14 w-full items-center justify-center gap-3 border border-outline-variant font-headline text-sm font-bold uppercase tracking-[0.16em] text-on-surface transition-colors hover:border-on-surface hover:bg-surface-container-high disabled:cursor-wait disabled:opacity-60"
            >
              <span className={cn("material-symbols-outlined text-xl", exporting && "animate-spin")}>
                {exporting ? "progress_activity" : "download"}
              </span>
              {exporting ? "Exporting…" : "Download 4-angle mockup"}
            </button>
            <button
              type="button"
              onClick={handleSendToQuote}
              disabled={sending}
              className={cn(primaryButton, "disabled:cursor-wait disabled:opacity-80")}
            >
              {sending ? "Preparing your mockup…" : "Send to quote"}
              {!sending && <ArrowRight className="ink-arrow" />}
            </button>
            <p className="pt-1 text-center text-sm text-on-surface-variant">
              Your mockup is attached to the quote for you
            </p>
          </motion.div>
        )}
      </AnimatePresence>
    </aside>
  );
}

function CustomizerStage() {
  const { assets } = useCustomizer();
  const [viewSide, setViewSide] = useState<ViewSide>("front");

  return (
    <div className="relative h-full w-full overflow-hidden bg-surface-container-lowest">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(var(--surface-low)_1px,transparent_1px),linear-gradient(90deg,var(--surface-low)_1px,transparent_1px)] [background-size:48px_48px]"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-[55%] h-[560px] w-[560px] -translate-x-1/2 -translate-y-1/2 bg-[radial-gradient(circle,rgba(227,30,36,0.2),transparent_65%)]"
      />
      {/* A still of the same blank, rendered from shirt.glb at the stage's camera. The
          camera's vertical FOV is fixed, so at full stage height it lines up with the 3D
          shirt at any width. It paints at once (the LCP on phones) and steps aside once
          the model is ready (Scene sets data-studio-ready on <html>). */}
      <Image
        src={studioBlank}
        alt=""
        preload
        sizes="(min-width: 1024px) 460px, 200px"
        className="pointer-events-none absolute left-1/2 top-0 h-full w-auto max-w-none -translate-x-1/2 [[data-studio-ready]_&]:hidden"
      />
      <motion.div
        className="relative z-10 h-full w-full"
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.8, ease: EASE_PRESS }}
      >
        <Scene viewSide={viewSide} />
      </motion.div>

      {/* Shown until the shirt model has loaded (Scene sets data-studio-ready on <html>). */}
      <p
        role="status"
        className="sr-only [[data-studio-ready]_&]:hidden"
      >
        Loading the 3D blank
      </p>

      <div
        role="group"
        aria-label="Camera"
        className="absolute left-1/2 top-4 z-20 flex -translate-x-1/2 border border-outline-variant/40 bg-surface-container-lowest/85 p-1 backdrop-blur-md"
      >
        <StageToggle active={viewSide === "front"} onClick={() => setViewSide("front")} icon="south" label="Front" />
        <StageToggle active={viewSide === "back"} onClick={() => setViewSide("back")} icon="north" label="Back" />
      </div>

      <p className="spec pointer-events-none absolute bottom-4 left-1/2 z-20 w-full -translate-x-1/2 px-4 text-center text-xs text-on-surface-variant">
        <span className="sm:hidden">Drag to spin · Pinch to zoom</span>
        <span className="hidden sm:inline">Drag to spin 360° · Scroll to zoom · Click a print to edit it</span>
      </p>

      <StudioGuidePrompt hasDesign={assets.length > 0} />
    </div>
  );
}

function StageToggle({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: string;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      title={`View ${label.toLowerCase()}`}
      className={cn(
        "relative flex min-h-10 items-center gap-2 px-4 font-headline text-[13px] font-bold uppercase tracking-[0.14em] transition-colors",
        active ? "group text-accent-ink" : "group text-on-surface-variant hover:bg-surface-container-high/70 hover:text-on-surface",
      )}
    >
      {!active && (
        <span
          aria-hidden
          className="absolute inset-x-0 bottom-0 h-[2px] origin-left scale-x-0 bg-brand transition-transform duration-300 ease-out group-hover:scale-x-100"
        />
      )}
      {active && (
        <motion.span
          layoutId="stage-toggle"
          className="absolute inset-0 bg-surface-container-high transition-colors group-hover:bg-surface-container-highest"
          transition={{ type: "spring", stiffness: 420, damping: 36 }}
        />
      )}
      <span className="material-symbols-outlined relative text-base">{icon}</span>
      <span className="relative">{label}</span>
    </button>
  );
}

export default function CustomizerPage() {
  return (
    <CustomizerProvider>
      <CustomizerShell />
    </CustomizerProvider>
  );
}

/**
 * Lives inside the CustomizerProvider so it can read `hydrated`/`draftRestored`
 * and gate the full UI behind hydration to avoid Next.js SSR hydration
 * mismatches (the saved draft only exists on the client).
 */
function CustomizerShell() {
  const { hydrated, draftRestored } = useCustomizer();

  // Fire the "draft restored" notice exactly once, after hydration, only on the
  // client. Runs after Toaster is mounted so the toast actually appears.
  useEffect(() => {
    if (hydrated && draftRestored) {
      toast.success("Draft restored — your design is back.");
    }
  }, [hydrated, draftRestored]);

  // SSR-safe hydration gate: this placeholder is identical on the server and
  // the first client render (hydrated === false on both), so there is no
  // hydration mismatch. The restored draft only swaps in once we've read
  // localStorage on the client.
  return (
    <>
      <Toaster richColors />
      {!hydrated ? (
        // Same frame as the studio below: the stage shows the still of the blank from the
        // first HTML paint (it is the phone LCP), so nothing jumps when the studio swaps in.
        <main className="relative flex h-[100dvh] w-full flex-col overflow-hidden bg-background lg:flex-row">
          <h1 className="sr-only">3D Studio</h1>
          <section className="h-[50vh] w-full shrink-0 pt-16 lg:h-full lg:w-[62%] lg:pt-0">
            <div className="relative h-full w-full overflow-hidden bg-surface-container-lowest">
              <div
                aria-hidden
                className="pointer-events-none absolute inset-0 bg-[linear-gradient(var(--surface-low)_1px,transparent_1px),linear-gradient(90deg,var(--surface-low)_1px,transparent_1px)] [background-size:48px_48px]"
              />
              <Image
                src={studioBlank}
                alt=""
                preload
                sizes="(min-width: 1024px) 460px, 200px"
                className="pointer-events-none absolute left-1/2 top-0 h-full w-auto max-w-none -translate-x-1/2"
              />
            </div>
          </section>
          <div className="flex h-[50vh] w-full items-center justify-center lg:h-full lg:w-[38%] lg:border-l lg:border-outline-variant/30">
            <div className="flex flex-col items-center gap-4 text-center">
              <RegistrationMark className="h-14 w-14 animate-spin text-on-surface" />
              <p className="spec text-xs text-on-surface-variant">Restoring your design…</p>
            </div>
          </div>
        </main>
      ) : (
        <main className="relative flex h-[100dvh] w-full flex-col overflow-hidden bg-background lg:flex-row">
          <a href="#studio-wizard" className="skip-link">
            Skip to the design wizard
          </a>
          <h1 className="sr-only">3D Studio</h1>
          {/* Overlaps the stage's Front/Back toggle on desktop, so only the
              link itself takes clicks. */}
          <header className="pointer-events-none absolute left-0 top-0 z-30 flex w-full items-center justify-between px-4 py-4 lg:w-[62%] lg:px-6">
            <Link
              href="/"
              className="pointer-events-auto flex min-h-11 items-center gap-3 text-on-surface transition-colors hover:text-brand"
            >
              <span className="material-symbols-outlined text-xl">arrow_back</span>
              <Image src="/images/art-n-me-logo.jpg" alt="" width={32} height={32} className="h-8 w-8 object-cover" />
              <span className="font-headline text-sm font-bold uppercase tracking-[0.08em]">
                Art &apos;n Me
              </span>
            </Link>
            <span className="spec hidden items-center gap-2 text-xs text-on-surface-variant sm:flex">
              <span className="h-2 w-2 bg-success" />
              Draft autosaved
            </span>
          </header>

          <section className="h-[50vh] w-full shrink-0 pt-16 lg:h-full lg:w-[62%] lg:pt-0">
            <CustomizerStage />
          </section>

          <motion.section
            id="studio-wizard"
            tabIndex={-1}
            className="h-[50vh] w-full outline-none lg:h-full lg:w-[38%] lg:border-l lg:border-outline-variant/30"
            initial={{ opacity: 0, x: 40 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.6, delay: 0.15, ease: EASE_PRESS }}
          >
            <ConfigPanel />
          </motion.section>
        </main>
      )}
    </>
  );
}

"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

// Desktop: the Help button folds to its icon once the page is scrolled, so the wide
// "New here? Help" label never parks on top of content further down.
const subscribeScroll = (onChange: () => void) => {
  window.addEventListener("scroll", onChange, { passive: true });
  return () => window.removeEventListener("scroll", onChange);
};
const isScrolled = () => window.scrollY > 120;
const notScrolled = () => false;
import dynamic from "next/dynamic";
import { usePathname, useRouter } from "next/navigation";
import { CircleHelp } from "lucide-react";
import { TOUR_STEPS, nextAfterNavigation } from "@/lib/tour";

// Loaded on first use; see tour-panels.tsx.
const HelpDialog = dynamic(() => import("./tour-panels").then((m) => m.HelpDialog), { ssr: false });
const TourOverlay = dynamic(() => import("./tour-panels").then((m) => m.TourOverlay), { ssr: false });

/** Set once the first-visit welcome has been shown, however it was closed. */
const OFFERED_KEY = "artnme_tour_offered";
/** Pages where a first-time popup would get in the way (customers arriving from an emailed tracking link). */
const NO_AUTO_OFFER = ["/track/"];

/**
 * Help for first-time (and not very techy) customers, mounted once in the
 * public layout so it survives page changes:
 * - a welcome popup on the first visit offering a step-by-step guide,
 * - a Help button that brings the same offer back any time,
 * - the guide itself: the page is dimmed and one thing at a time is lit up
 *   with a large-print card saying what to do.
 */
export function SiteTour() {
  const pathname = usePathname();
  const router = useRouter();
  const [helpOpen, setHelpOpen] = useState(false);
  // Becomes true the first time Help opens and stays true, so the dialog can animate closed.
  const [helpMounted, setHelpMounted] = useState(false);
  if (helpOpen && !helpMounted) setHelpMounted(true);
  const [firstVisit, setFirstVisit] = useState(false);
  const [step, setStep] = useState<number | null>(null);

  // Offer the guide on a first visit by labelling the Help button "New here?".
  // It never opens a dialog by itself: a modal over the first screen hid the
  // shop from every new visitor. localStorage is only readable
  // in the browser, so this runs after hydration.
  useEffect(() => {
    if (NO_AUTO_OFFER.some((p) => window.location.pathname.startsWith(p))) return;
    let offered = false;
    try {
      offered = window.localStorage.getItem(OFFERED_KEY) === "1";
    } catch {
      // Blocked storage: treat as offered so the popup doesn't nag on every page.
      offered = true;
    }
    if (offered) return;
    const t = window.setTimeout(() => setFirstVisit(true), 1200);
    return () => window.clearTimeout(t);
  }, []);

  const onHelpOpenChange = (open: boolean) => {
    setHelpOpen(open);
    if (!open && firstVisit) {
      setFirstVisit(false);
      try {
        window.localStorage.setItem(OFFERED_KEY, "1");
      } catch {
        // Nothing to remember it in; the popup may show again next visit.
      }
    }
  };

  const scrolled = useSyncExternalStore(subscribeScroll, isScrolled, notScrolled);

  // Phones: the Help button steps aside while a form is on screen, so it never sits on a field.
  const [formInView, setFormInView] = useState(false);
  // All sizes: it also steps aside when a marked control ([data-help-avoid], e.g. the footer's
  // last row or the map's directions button) scrolls into the bottom corner it occupies.
  const [avoid, setAvoid] = useState(false);
  // Phones: it also steps aside while the reader scrolls down and returns on the way back up,
  // so it never sits on a card or a line of copy mid-read.
  const [scrollingDown, setScrollingDown] = useState(false);
  useEffect(() => {
    let lastY = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      if (Math.abs(y - lastY) < 8) return;
      setScrollingDown(y > lastY && y > 120);
      lastY = y;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  useEffect(() => {
    const watch = (selector: string, set: (v: boolean) => void, rootMargin?: string) => {
      const els = document.querySelectorAll(selector);
      if (els.length === 0) return () => {};
      const visible = new Set<Element>();
      const io = new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            if (e.isIntersecting) visible.add(e.target);
            else visible.delete(e.target);
          }
          set(visible.size > 0);
        },
        { rootMargin },
      );
      els.forEach((el) => io.observe(el));
      return () => {
        io.disconnect();
        set(false);
      };
    };
    const stopForms = watch("main form", setFormInView);
    // Root shrunk to the bottom 18% of the viewport: only "is it near the button?" matters.
    const stopAvoid = watch("[data-help-avoid]", setAvoid, "-82% 0px 0px 0px");
    return () => {
      stopForms();
      stopAvoid();
    };
  }, [pathname]);

  const compact = scrolled || formInView;

  // Follow page changes made while the tour is open (same pattern as Navbar's menu).
  const [lastPath, setLastPath] = useState(pathname);
  if (pathname !== lastPath) {
    setLastPath(pathname);
    if (step !== null) setStep(nextAfterNavigation(step, pathname));
  }

  // Take the customer to the page the current step is on.
  const stepPath = step === null ? null : TOUR_STEPS[step].path;
  useEffect(() => {
    if (stepPath && stepPath !== pathname) router.push(stepPath);
  }, [stepPath, pathname, router]);

  const startTour = () => {
    onHelpOpenChange(false);
    setStep(0);
  };

  return (
    <>
      <button
        type="button"
        data-tour="help-button"
        onClick={() => setHelpOpen(true)}
        data-form-in-view={formInView || undefined}
        data-avoid={avoid || undefined}
        data-scrolling-down={scrollingDown || undefined}
        className={`help-button fixed bottom-4 right-4 z-30 flex h-12 w-12 items-center justify-center border border-white/20 bg-[#161514] font-headline text-base font-bold uppercase tracking-[0.08em] text-white shadow-[0_12px_32px_rgba(0,0,0,0.35)] ink-fill [--ink-flood:#e31e24] [--ink-flood-fg:#fff] md:bottom-6 md:right-6 ${compact ? "md:h-14 md:w-14" : "md:h-auto md:min-h-14 md:w-auto md:justify-start md:gap-2.5 md:px-5"}`}
      >
        <CircleHelp aria-hidden className="h-6 w-6" />
        <span className={`sr-only flex-col items-start leading-none ${compact ? "" : "md:not-sr-only md:flex"}`}>
          {firstVisit && <span className="spec mb-1 text-[11px] text-[#ff8a8e] [.help-button:hover_&]:text-white">New here?</span>}
          Help
        </span>
        {/* Phone: the label is hidden, so a first visit shows a red dot instead */}
        {firstVisit && <span aria-hidden className={`absolute right-1.5 top-1.5 h-2 w-2 bg-brand ${compact ? "" : "md:hidden"}`} />}
      </button>

      {helpMounted && (
        <HelpDialog
          open={helpOpen}
          onOpenChange={onHelpOpenChange}
          firstVisit={firstVisit}
          onStartTour={startTour}
        />
      )}

      {step !== null && (
        <TourOverlay
          step={step}
          onStep={setStep}
          onClose={() => setStep(null)}
          onPage={pathname === TOUR_STEPS[step].path}
        />
      )}
    </>
  );
}

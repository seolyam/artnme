"use client";

import { useEffect, useRef } from "react";

declare global {
  interface Window {
    __anmNavigated?: boolean;
  }
}

/**
 * Runs on every public route change. The first page load shows nothing extra
 * (no cover over the LCP). After that, each navigation lifts a red plate off
 * the new page like a sheet coming off the press. The page under it is fully
 * rendered the whole time; only the plate moves.
 */
export default function PublicTemplate({ children }: { children: React.ReactNode }) {
  const plate = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = plate.current;
    const navigated = window.__anmNavigated;
    window.__anmNavigated = true;
    if (!el || !navigated) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    el.animate(
      [
        { clipPath: "inset(0 0 0 0)", visibility: "visible" },
        { clipPath: "inset(0 0 100% 0)", visibility: "visible" },
      ],
      { duration: 620, easing: "cubic-bezier(0.77, 0, 0.18, 1)" },
    );
  }, []);

  return (
    <>
      <div
        ref={plate}
        aria-hidden
        className="pointer-events-none invisible fixed inset-0 z-[60] flex items-end justify-between bg-brand p-6 md:p-10"
      >
        <span className="spec text-white">Art &apos;n Me</span>
        <span className="spec text-white">Next sheet</span>
      </div>
      {children}
    </>
  );
}

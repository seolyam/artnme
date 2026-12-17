"use client";

import { useState } from "react";

/**
 * The Google map ignores the pointer until it's clicked. Scrolling the page over it then
 * scrolls the page, instead of raising Google's "use ctrl + scroll to zoom" scrim.
 */
export function MapEmbed({ src, title, className }: { src: string; title: string; className?: string }) {
  const [active, setActive] = useState(false);
  return (
    <>
      <iframe
        title={title}
        src={src}
        loading="lazy"
        referrerPolicy="no-referrer-when-downgrade"
        className={className}
        style={{ pointerEvents: active ? "auto" : "none" }}
      />
      {!active && (
        <button
          type="button"
          onClick={() => setActive(true)}
          aria-label="Use the map: pan and zoom"
          className="group absolute inset-0 cursor-pointer"
        >
          <span className="spec absolute bottom-6 right-6 bg-background/90 px-3 py-2 text-xs text-on-surface-variant opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
            Click to move the map
          </span>
        </button>
      )}
    </>
  );
}

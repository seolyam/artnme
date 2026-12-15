"use client";

import { useEffect } from "react";

/**
 * The 404 sits outside the public template, so it never sets the flag the
 * template reads. Setting it here means leaving the 404 plays the same red
 * plate as every other in-site navigation.
 */
export function MarkNavigated() {
  useEffect(() => {
    window.__anmNavigated = true;
  }, []);
  return null;
}

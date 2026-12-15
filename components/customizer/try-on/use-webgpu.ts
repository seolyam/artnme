"use client";

import { useEffect, useState } from "react";

/**
 * Whether this browser can run the fitting room's cloth solver: true only once a WebGPU
 * adapter is actually handed out (navigator.gpu alone exists on devices whose GPU is
 * blocklisted). False during SSR and while checking, so nothing flashes in and out.
 */
export function useWebGpu() {
  const [ok, setOk] = useState(false);
  useEffect(() => {
    let live = true;
    const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
    gpu
      ?.requestAdapter()
      .then((adapter) => live && setOk(adapter !== null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return ok;
}

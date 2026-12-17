"use client";

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Bell, BellOff } from "lucide-react";
import { toast } from "sonner";
import { getLiveStatus } from "@/app/actions/orders";
import { disablePush, enablePush, pushSupported, sendTestAlert } from "@/lib/push/client";
import { cn } from "@/lib/utils";

const POLL_MS = 30_000;
const ALERTS_KEY = "artnme:web-quote-alerts";

function alertsEnabled() {
  try {
    return localStorage.getItem(ALERTS_KEY) === "on";
  } catch {
    return false;
  }
}

// The setting lives in localStorage; both sidebars (desktop + phone menu)
// subscribe so they stay in step.
const alertListeners = new Set<() => void>();
function subscribeAlerts(cb: () => void) {
  alertListeners.add(cb);
  window.addEventListener("storage", cb);
  return () => {
    alertListeners.delete(cb);
    window.removeEventListener("storage", cb);
  };
}

/** The web-quote alerts switch, shared by the sidebars and the phone setup banner. */
export function useAlertsOn() {
  return useSyncExternalStore(subscribeAlerts, alertsEnabled, () => false);
}

/**
 * Turns web-quote alerts on or off for this browser. With push set up
 * (pushKey), on also subscribes the phone so alerts arrive with the app
 * closed. Call it from a tap: it may show Chrome's notification prompt.
 */
export async function setAlertsOn(next: boolean, pushKey?: string | null) {
  let pushed: Awaited<ReturnType<typeof enablePush>> | null = null;
  if (next && pushKey) {
    pushed = await enablePush(pushKey);
  } else if (next && "Notification" in window && Notification.permission === "default") {
    await Notification.requestPermission().catch(() => {});
  }
  if (!next) await disablePush();
  try {
    localStorage.setItem(ALERTS_KEY, next ? "on" : "off");
  } catch {
    // Private mode: the setting just won't stick.
  }
  alertListeners.forEach((l) => l());
  if (!next) {
    toast.success("Web quote alerts turned off");
    return;
  }
  chime();
  if (pushed === "on") {
    toast.success("Alerts on. This phone will ring for new web quotes, even with the app closed.", {
      duration: 12_000,
      action: { label: "Send a test", onClick: () => void testAlert() },
    });
  } else if (pushed === "denied") {
    toast.warning("Notifications are blocked for this site, so you'll only hear a chime while the portal is open.", {
      description: "To allow them: Chrome menu → Settings → Site settings → Notifications.",
      duration: 12_000,
    });
  } else if (pushed === "failed") {
    toast.warning("Couldn't set up alerts on this phone, so you'll only hear a chime while the portal is open.", {
      description: "Check the internet connection and turn alerts off and on again.",
      duration: 12_000,
    });
  } else {
    toast.success("You'll hear a chime for new web quotes");
  }
}

/** Pushes a test alert to this phone, so staff can hear it work. */
export async function testAlert() {
  const ok = await sendTestAlert();
  if (ok) toast.success("Test sent. It should show in a few seconds, even with the app closed.");
  else toast.warning("Couldn't send a test. Turn alerts off and on again, then retry.");
}

/** Two short rising beeps, made on the fly so there's no sound file to load. */
function chime() {
  try {
    const Ctx =
      window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    [660, 880].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      osc.type = "sine";
      const t = ctx.currentTime + i * 0.18;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.17);
    });
    setTimeout(() => ctx.close(), 800);
  } catch {
    // No audio available; the toast still shows.
  }
}

/**
 * Keeps every dashboard page current without a reload: polls a tiny status
 * probe and refreshes the page data when another staff member changes
 * something. New web quotes also get a toast and, if switched on, a chime
 * plus a browser notification while the portal is in the background.
 */
export function LiveUpdates({ pushKey }: { pushKey?: string | null }) {
  const router = useRouter();
  const pathname = usePathname();
  const last = useRef<{ lastEvent: string | null; latestWebQuote: string | null } | null>(null);
  const stale = useRef(false);
  const pathRef = useRef(pathname);

  useEffect(() => {
    pathRef.current = pathname;
  }, [pathname]);

  const refreshIfSafe = useCallback(() => {
    // Don't yank the page while someone is typing or filling in an order form.
    const typing =
      document.activeElement instanceof HTMLInputElement ||
      document.activeElement instanceof HTMLTextAreaElement;
    const onForm = /\/(new|edit)$/.test(pathRef.current);
    if (document.visibilityState === "visible" && !typing && !onForm) {
      stale.current = false;
      router.refresh();
    } else {
      stale.current = true;
    }
  }, [router]);

  const check = useCallback(async () => {
    let status;
    try {
      status = await getLiveStatus();
    } catch {
      return; // offline or signed out; try again next tick
    }
    const prev = last.current;
    last.current = { lastEvent: status.lastEvent, latestWebQuote: status.latestWebQuote };
    if (!prev) return;

    if (status.latestWebQuote && status.latestWebQuote !== prev.latestWebQuote) {
      toast("New web quote from the website", {
        description: `${status.webQuotes} waiting in Pending`,
        action: { label: "Open board", onClick: () => router.push("/dashboard/orders") },
        duration: 15_000,
      });
      if (alertsEnabled()) {
        chime();
        if (document.hidden && "Notification" in window && Notification.permission === "granted") {
          new Notification("New web quote", { body: "A customer just asked for a quote.", tag: "web-quote" });
        }
      }
    }

    if (status.lastEvent !== prev.lastEvent) refreshIfSafe();
  }, [router, refreshIfSafe]);

  useEffect(() => {
    check();
    const id = setInterval(check, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (stale.current) refreshIfSafe();
      check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [check, refreshIfSafe]);

  // Alerts turned on before push existed, or a new key: subscribe quietly.
  // Only when permission is already granted, so no prompt appears unasked.
  useEffect(() => {
    if (pushKey && alertsEnabled() && pushSupported() && Notification.permission === "granted") {
      void enablePush(pushKey);
    }
  }, [pushKey]);

  return null;
}

/** Sidebar switch for the web-quote chime, pop-up and (with push set up) phone alerts. */
export function AlertsToggle({ className, pushKey }: { className?: string; pushKey?: string | null }) {
  const on = useAlertsOn();

  function toggle() {
    void setAlertsOn(!on, pushKey);
  }

  return (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={on}
      className={cn(
        "flex min-h-11 w-full items-center gap-3 px-3.5 text-sm transition-colors",
        on ? "text-on-surface" : "text-on-surface-variant hover:text-on-surface",
        className,
      )}
    >
      {on ? <Bell className="h-4 w-4 text-brand" /> : <BellOff className="h-4 w-4" />}
      Web quote alerts
      <span className="spec ml-auto text-[10px]">{on ? "On" : "Off"}</span>
    </button>
  );
}

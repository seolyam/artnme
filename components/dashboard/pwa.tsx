"use client";

import { useEffect, useSyncExternalStore } from "react";
import { BellRing, Download, MessageCircleWarning, Share, X } from "lucide-react";
import { toast } from "sonner";
import { registerServiceWorker, pushSupported } from "@/lib/push/client";
import { installHint, type InstallHint } from "@/lib/pwa/install-hint";
import { setAlertsOn, useAlertsOn } from "@/components/dashboard/live-updates";
import { cn } from "@/lib/utils";

// ─── Install ────────────────────────────────────────────────────────────────

/** Chrome's install event (not in the DOM types yet). */
type InstallEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> };

let installEvent: InstallEvent | null = null;
const installListeners = new Set<() => void>();

function setInstallEvent(e: InstallEvent | null) {
  installEvent = e;
  installListeners.forEach((l) => l());
}

// Listen as soon as this module loads: Chrome fires the event once, early.
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    // Keep Chrome's own mini-bar from showing; the banner and menu offer it instead.
    e.preventDefault();
    setInstallEvent(e as InstallEvent);
  });
  window.addEventListener("appinstalled", () => setInstallEvent(null));
}

function subscribeInstall(cb: () => void) {
  installListeners.add(cb);
  return () => {
    installListeners.delete(cb);
  };
}

function useCanInstall() {
  return useSyncExternalStore(subscribeInstall, () => installEvent !== null, () => false);
}

async function promptInstall() {
  const e = installEvent;
  if (!e) return;
  await e.prompt();
  await e.userChoice.catch(() => null);
  setInstallEvent(null); // each event can prompt only once
}

const STANDALONE = "(display-mode: standalone)";

function subscribeStandalone(cb: () => void) {
  const mq = window.matchMedia(STANDALONE);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
}

/** True inside the installed app (no browser bar). */
function useStandalone() {
  return useSyncExternalStore(subscribeStandalone, () => window.matchMedia(STANDALONE).matches, () => false);
}

function readInstallHint(): InstallHint | null {
  return installHint({
    ua: navigator.userAgent,
    platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints,
    // navigator.standalone: older iOS only reports the installed app this way.
    standalone:
      window.matchMedia(STANDALONE).matches || (navigator as Navigator & { standalone?: boolean }).standalone === true,
  });
}

/** Install help for phones with no install button of their own (iPhone, Messenger's browser). */
function useInstallHint() {
  return useSyncExternalStore(subscribeStandalone, readInstallHint, () => null);
}

const HINT_STEPS: Record<InstallHint, { title: string; body: string }> = {
  ios: {
    title: "Add the staff app to this iPhone",
    body: "Tap the Share button (the square with an arrow), then Add to Home Screen, then Add. Open the portal from the new icon from now on.",
  },
  "in-app": {
    title: "Open this in Chrome or Safari first",
    body: "Messenger and Facebook can't install apps. Tap the ⋯ menu, choose Open in browser, then install from there.",
  },
};

/** Registers the service worker once per page load (push alerts, offline page). */
export function ServiceWorkerSetup() {
  useEffect(() => {
    registerServiceWorker().catch(() => {});
  }, []);
  return null;
}

/**
 * Menu entry. Installs straight away where Chrome offers it; on iPhone or in
 * Messenger's browser it shows the steps instead. Hidden once installed.
 */
export function InstallAppButton({ onNavigate, className }: { onNavigate?: () => void; className?: string }) {
  const canInstall = useCanInstall();
  const hint = useInstallHint();
  if (!canInstall && !hint) return null;
  return (
    <button
      type="button"
      onClick={() => {
        onNavigate?.();
        if (canInstall) void promptInstall();
        else if (hint) toast.info(HINT_STEPS[hint].title, { description: HINT_STEPS[hint].body, duration: 15_000 });
      }}
      className={cn(
        "flex min-h-11 w-full items-center gap-3 px-3.5 text-sm font-semibold text-on-surface transition-colors hover:text-accent-ink",
        className,
      )}
    >
      <Download className="h-4 w-4 text-brand" />
      Install the app
    </button>
  );
}

// ─── Phone setup banner ─────────────────────────────────────────────────────

const DISMISS_KEY = "artnme:setup-dismissed";
const DISMISS_DAYS = 14;
const dismissListeners = new Set<() => void>();

function subscribeDismiss(cb: () => void) {
  dismissListeners.add(cb);
  return () => {
    dismissListeners.delete(cb);
  };
}

function dismissedRaw() {
  try {
    return localStorage.getItem(DISMISS_KEY) ?? "";
  } catch {
    return "";
  }
}

function isDismissed(raw: string, kind: string) {
  try {
    const at = (JSON.parse(raw || "{}") as Record<string, number>)[kind];
    return typeof at === "number" && Date.now() - at < DISMISS_DAYS * 86_400_000;
  } catch {
    return false;
  }
}

function dismiss(kind: string) {
  try {
    const all = JSON.parse(dismissedRaw() || "{}") as Record<string, number>;
    localStorage.setItem(DISMISS_KEY, JSON.stringify({ ...all, [kind]: Date.now() }));
  } catch {
    // Private mode: it shows again next visit.
  }
  dismissListeners.forEach((l) => l());
}

function notificationPermission() {
  return "Notification" in window ? Notification.permission : "unsupported";
}

/**
 * One card at the top of the dashboard on phones: first "install the app"
 * (or, on iPhone and in Messenger, how to), then, inside the installed app,
 * "turn on quote alerts". Each can be put off for two weeks.
 */
export function PhoneSetupBanner({ pushKey }: { pushKey?: string | null }) {
  const canInstall = useCanInstall();
  const standalone = useStandalone();
  const hint = useInstallHint();
  const alertsOn = useAlertsOn();
  const dismissed = useSyncExternalStore(subscribeDismiss, dismissedRaw, () => "");
  // getSnapshot runs on every render, so this is fresh after the alerts switch re-renders us.
  const permission = useSyncExternalStore(subscribeDismiss, notificationPermission, () => "default");

  const kind =
    canInstall && !standalone
      ? "install"
      : hint
        ? hint
        : standalone && pushKey && !alertsOn && permission !== "denied" && pushSupported()
        ? "alerts"
        : null;
  if (!kind || isDismissed(dismissed, kind)) return null;

  const copy: { icon: typeof Download; title: string; body: string; action?: string; run?: () => void } =
    kind === "ios"
      ? { icon: Share, ...HINT_STEPS.ios }
      : kind === "in-app"
        ? {
            icon: MessageCircleWarning,
            ...HINT_STEPS["in-app"],
            action: "Copy link",
            run: () =>
              void navigator.clipboard
                ?.writeText(window.location.href)
                .then(() => toast.success("Link copied. Paste it into Chrome or Safari."))
                .catch(() => toast.error("Couldn't copy. Use the ⋯ menu instead.")),
          }
        : kind === "install"
      ? {
          icon: Download,
          title: "Install the staff app on this phone",
          body: "It opens straight to the dashboard from your home screen, without the browser bar.",
          action: "Install",
          run: () => void promptInstall(),
        }
      : {
          icon: BellRing,
          title: "Get new quote alerts on this phone",
          body: "Your phone rings when a customer sends a quote, even with the app closed.",
          action: "Turn on",
          run: () => void setAlertsOn(true, pushKey),
        };

  return (
    <section
      aria-label={copy.title}
      className="mb-5 flex items-start gap-3 border border-outline-variant/60 bg-surface-container-low p-4 md:hidden print:hidden"
    >
      <copy.icon className="mt-0.5 h-5 w-5 shrink-0 text-brand" />
      <div className="min-w-0 flex-1">
        <p className="font-semibold">{copy.title}</p>
        <p className="mt-1 text-sm text-on-surface-variant">{copy.body}</p>
        <div className="mt-3 flex gap-2">
          {copy.action && (
            <button
              type="button"
              onClick={copy.run}
              className="inline-flex min-h-11 items-center bg-brand px-5 text-sm font-bold text-white"
            >
              {copy.action}
            </button>
          )}
          <button
            type="button"
            onClick={() => dismiss(kind)}
            className={cn(
              "inline-flex min-h-11 items-center px-3 text-sm",
              copy.action ? "text-on-surface-variant" : "border border-outline-variant px-5 font-semibold text-on-surface",
            )}
          >
            {copy.action ? "Not now" : "Got it"}
          </button>
        </div>
      </div>
      <button
        type="button"
        aria-label="Close"
        onClick={() => dismiss(kind)}
        className="-m-2 flex h-11 w-11 shrink-0 items-center justify-center text-on-surface-variant"
      >
        <X className="h-4 w-4" />
      </button>
    </section>
  );
}

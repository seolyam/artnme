import { removePushSubscription, savePushSubscription, sendTestPush } from "@/app/actions/push";

/** Push needs a service worker, the Push API and notifications (all in Chrome on Android). */
export function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** Registers public/sw.js (push alerts and the offline page). Safe to call often. */
export async function registerServiceWorker(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
}

/** The VAPID public key (base64url) as the bytes PushManager.subscribe wants. */
function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const base64 = (base64url + "=".repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function sameKey(current: ArrayBuffer | null, wanted: Uint8Array): boolean {
  if (!current) return false;
  const a = new Uint8Array(current);
  return a.length === wanted.length && a.every((v, i) => v === wanted[i]);
}

async function readyWithin(ms: number): Promise<ServiceWorkerRegistration | null> {
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

export type PushResult = "on" | "denied" | "unsupported" | "failed";

/**
 * Subscribes this browser to staff push alerts and saves it on the server.
 * Call it from a tap: the first call shows Chrome's notification prompt.
 */
export async function enablePush(publicKey: string): Promise<PushResult> {
  if (!pushSupported()) return "unsupported";
  const permission =
    Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
  if (permission !== "granted") return "denied";
  try {
    await registerServiceWorker();
    const reg = await readyWithin(10_000);
    if (!reg) return "failed";
    const key = keyBytes(publicKey);
    let sub = await reg.pushManager.getSubscription();
    // Subscribed with an older key (keys were rotated): start over.
    if (sub && !sameKey(sub.options.applicationServerKey, key)) {
      await sub.unsubscribe();
      sub = null;
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const res = await savePushSubscription(sub.toJSON());
    return res.ok ? "on" : "failed";
  } catch {
    return "failed";
  }
}

/** Asks the server to push a test alert to this browser only. */
export async function sendTestAlert(): Promise<boolean> {
  if (!pushSupported()) return false;
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    const sub = await reg?.pushManager.getSubscription();
    if (!sub) return false;
    return (await sendTestPush(sub.endpoint)).ok;
  } catch {
    return false;
  }
}

/** Unsubscribes this browser and forgets it on the server. */
export async function disablePush(): Promise<void> {
  if (!pushSupported()) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    const sub = await reg?.pushManager.getSubscription();
    if (!sub) return;
    await removePushSubscription(sub.endpoint);
    await sub.unsubscribe();
  } catch {
    // Offline or already gone; the server drops dead subscriptions on the next send.
  }
}

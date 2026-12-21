import { z } from "zod";

/**
 * Hosts of the browsers' push services. A subscription's endpoint is a URL the
 * server later POSTs to, so only these are accepted: anything else would let a
 * signed-in user point the server at an arbitrary address.
 */
const EXACT_HOSTS = new Set(["fcm.googleapis.com", "web.push.apple.com"]);
const HOST_SUFFIXES = [".push.services.mozilla.com", ".notify.windows.com", ".push.apple.com"];

export function isPushEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return false;
  const host = url.hostname;
  return EXACT_HOSTS.has(host) || HOST_SUFFIXES.some((s) => host.endsWith(s));
}

const base64url = z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+=*$/);

const subscriptionSchema = z.object({
  endpoint: z.string().max(1000).refine(isPushEndpoint),
  keys: z.object({ p256dh: base64url, auth: base64url }),
});

export type StoredSubscription = { endpoint: string; p256dh: string; auth: string };

/** Reads what the browser's PushSubscription.toJSON() sent; null if it isn't one. */
export function parsePushSubscription(input: unknown): StoredSubscription | null {
  const parsed = subscriptionSchema.safeParse(input);
  if (!parsed.success) return null;
  const { endpoint, keys } = parsed.data;
  return { endpoint, p256dh: keys.p256dh, auth: keys.auth };
}

/** What the service worker shows (public/sw.js reads these fields). */
export type PushMessage = { title: string; body: string; url: string; tag: string };

/**
 * New web quote alert. It shows on the lock screen, so it leaves out the
 * customer's name and contact details.
 */
export function newQuotePush(input: { orderNumber: number; quantity: number; productLabel: string }): PushMessage {
  return {
    title: `New web quote #${String(input.orderNumber).padStart(4, "0")}`,
    body: `${input.quantity}× ${input.productLabel} · open the board to reply`,
    url: "/dashboard/orders",
    tag: "web-quote",
  };
}

/**
 * The 8 AM summary for staff phones, most urgent first. Counts only, so it is
 * safe on a lock screen. Null on a day with nothing to report: no nagging.
 */
export function morningDigestPush(counts: {
  dueToday: number;
  overdue: number;
  readyForPickup: number;
  webQuotes: number;
}): PushMessage | null {
  const parts = [
    counts.overdue > 0 && `${counts.overdue} overdue`,
    counts.dueToday > 0 && `${counts.dueToday} due today`,
    counts.webQuotes > 0 && `${counts.webQuotes} web ${counts.webQuotes === 1 ? "quote" : "quotes"} waiting`,
    counts.readyForPickup > 0 && `${counts.readyForPickup} ready for pickup`,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return {
    title: "Good morning! Here's today at the shop",
    body: parts.join(" · "),
    url: "/dashboard",
    tag: "morning-digest",
  };
}

/** 404/410 from a push service mean the browser unsubscribed or the app was uninstalled. */
export function shouldDropSubscription(statusCode: number | undefined): boolean {
  return statusCode === 404 || statusCode === 410;
}

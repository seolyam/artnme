import "server-only";

import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/db";
import { profiles, pushSubscriptions } from "@/db/schema";
import { shouldDropSubscription, type PushMessage } from "./rules";

/** Both VAPID keys are set (pnpm dlx web-push generate-vapid-keys). Without them push is off. */
function vapidKeys() {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  return publicKey && privateKey ? { publicKey, privateKey } : null;
}

/** The key browsers subscribe with, or null when push alerts are off. Safe to send to the client. */
export function pushPublicKey(): string | null {
  return vapidKeys()?.publicKey ?? null;
}

type SubscriptionRow = { id: string; endpoint: string; p256dh: string; auth: string };

const subscriptionColumns = {
  id: pushSubscriptions.id,
  endpoint: pushSubscriptions.endpoint,
  p256dh: pushSubscriptions.p256dh,
  auth: pushSubscriptions.auth,
};

/**
 * Sends one message to the given browsers. Gives each push service 5 s and
 * deletes subscriptions the service reports as gone. Logs status codes only.
 * Returns how many were delivered.
 */
async function deliver(
  rows: SubscriptionRow[],
  message: PushMessage,
  keys: { publicKey: string; privateKey: string },
): Promise<number> {
  if (rows.length === 0) return 0;
  // Loaded on first use: web-push pulls in Node crypto/https.
  const { sendNotification } = await import("web-push");
  const payload = JSON.stringify(message);
  const vapidDetails = {
    subject: process.env.NEXT_PUBLIC_SITE_URL || "https://artnme.vercel.app",
    ...keys,
  };
  const gone: string[] = [];
  let sent = 0;
  await Promise.all(
    rows.map(async (row) => {
      try {
        await sendNotification({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, payload, {
          vapidDetails,
          TTL: 60 * 60 * 24,
          urgency: "high",
          timeout: 5000,
        });
        sent++;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (shouldDropSubscription(status)) gone.push(row.id);
        else console.error("[push] send failed", status ?? "no status");
      }
    }),
  );
  if (gone.length) await db.delete(pushSubscriptions).where(inArray(pushSubscriptions.id, gone));
  return sent;
}

/**
 * Sends a push alert to every active staff member's subscribed browsers.
 * Best-effort: never throws.
 */
export async function sendStaffPush(message: PushMessage): Promise<void> {
  const keys = vapidKeys();
  if (!keys) return;
  try {
    const rows = await db
      .select(subscriptionColumns)
      .from(pushSubscriptions)
      .innerJoin(profiles, eq(profiles.id, pushSubscriptions.userId))
      .where(isNull(profiles.deactivatedAt));
    await deliver(rows, message, keys);
  } catch (err) {
    console.error("[push] staff alert failed", err instanceof Error ? err.message : "unknown");
  }
}

/**
 * Sends to one browser, and only if it belongs to this staff member (the
 * "send a test" button). Never throws; true when the push service took it.
 */
export async function sendPushToOwnBrowser(userId: string, endpoint: string, message: PushMessage): Promise<boolean> {
  const keys = vapidKeys();
  if (!keys) return false;
  try {
    const rows = await db
      .select(subscriptionColumns)
      .from(pushSubscriptions)
      .where(and(eq(pushSubscriptions.endpoint, endpoint), eq(pushSubscriptions.userId, userId)));
    return (await deliver(rows, message, keys)) > 0;
  } catch (err) {
    console.error("[push] test alert failed", err instanceof Error ? err.message : "unknown");
    return false;
  }
}

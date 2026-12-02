import "server-only";

import { eq, inArray, isNull } from "drizzle-orm";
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

/**
 * Sends a push alert to every active staff member's subscribed browsers.
 * Best-effort: never throws, gives each push service 5 s, and deletes
 * subscriptions the service reports as gone. Logs status codes only.
 */
export async function sendStaffPush(message: PushMessage): Promise<void> {
  const keys = vapidKeys();
  if (!keys) return;
  try {
    const rows = await db
      .select({ id: pushSubscriptions.id, endpoint: pushSubscriptions.endpoint, p256dh: pushSubscriptions.p256dh, auth: pushSubscriptions.auth })
      .from(pushSubscriptions)
      .innerJoin(profiles, eq(profiles.id, pushSubscriptions.userId))
      .where(isNull(profiles.deactivatedAt));
    if (rows.length === 0) return;

    // Loaded on first use: web-push pulls in Node crypto/https.
    const { sendNotification } = await import("web-push");
    const payload = JSON.stringify(message);
    const vapidDetails = {
      subject: process.env.NEXT_PUBLIC_SITE_URL || "https://artnme.vercel.app",
      ...keys,
    };
    const gone: string[] = [];
    await Promise.all(
      rows.map(async (row) => {
        try {
          await sendNotification({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, payload, {
            vapidDetails,
            TTL: 60 * 60 * 24,
            urgency: "high",
            timeout: 5000,
          });
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          if (shouldDropSubscription(status)) gone.push(row.id);
          else console.error("[push] send failed", status ?? "no status");
        }
      }),
    );
    if (gone.length) await db.delete(pushSubscriptions).where(inArray(pushSubscriptions.id, gone));
  } catch (err) {
    console.error("[push] staff alert failed", err instanceof Error ? err.message : "unknown");
  }
}

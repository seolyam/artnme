"use server";

import { eq } from "drizzle-orm";
import { db } from "@/db";
import { pushSubscriptions } from "@/db/schema";
import { requireAuth } from "@/lib/auth";
import { parsePushSubscription } from "@/lib/push/rules";
import { pushPublicKey, sendPushToOwnBrowser } from "@/lib/push/send";

/** Saves this browser's push subscription for the signed-in staff member. */
export async function savePushSubscription(input: unknown): Promise<{ ok: boolean }> {
  const user = await requireAuth();
  if (!pushPublicKey()) return { ok: false };
  const sub = parsePushSubscription(input);
  if (!sub) return { ok: false };
  // A shared shop phone moves to whoever turned alerts on last.
  await db
    .insert(pushSubscriptions)
    .values({ userId: user.id, ...sub })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: { userId: user.id, p256dh: sub.p256dh, auth: sub.auth },
    });
  return { ok: true };
}

/** Sends a test alert to this browser only, so staff can check their phone rings. */
export async function sendTestPush(endpoint: unknown): Promise<{ ok: boolean }> {
  const user = await requireAuth();
  if (typeof endpoint !== "string" || endpoint.length > 1000) return { ok: false };
  const ok = await sendPushToOwnBrowser(user.id, endpoint, {
    title: "Test alert from Art 'n Me",
    body: "Alerts work on this phone. New web quotes will show up like this.",
    url: "/dashboard",
    tag: "test",
  });
  return { ok };
}

/** Stops alerts for this browser. Knowing the endpoint means being that browser. */
export async function removePushSubscription(endpoint: unknown): Promise<void> {
  await requireAuth();
  if (typeof endpoint !== "string" || endpoint.length > 1000) return;
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
}

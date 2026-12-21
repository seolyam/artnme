import "server-only";

import { isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { orders } from "@/db/schema";
import { WEB_QUOTE_PREFIX } from "@/lib/validators";
import { shopDayRange, shopToday } from "@/lib/time";

/**
 * The dashboard's order counts. No auth check here: callers do that
 * (getOrderStats needs a staff session, the morning cron needs CRON_SECRET).
 * It must not live in a "use server" file, where every export is callable
 * from the browser.
 */
export async function readOrderStats() {
  const { start: todayStart, end: todayEnd } = shopDayRange(shopToday());
  const now = new Date();

  const rows = await db
    .select({
      totalOrders: sql<number>`count(*)::int`,
      activeOrders: sql<number>`count(*) FILTER (WHERE ${orders.status} <> 'Completed')::int`,
      dueToday: sql<number>`count(*) FILTER (WHERE ${orders.dueDate} >= ${todayStart.toISOString()}::timestamptz AND ${orders.dueDate} < ${todayEnd.toISOString()}::timestamptz AND ${orders.status} <> 'Completed')::int`,
      overdueOrders: sql<number>`count(*) FILTER (WHERE ${orders.dueDate} < ${now.toISOString()}::timestamptz AND ${orders.status} <> 'Completed')::int`,
      readyForPickup: sql<number>`count(*) FILTER (WHERE ${orders.status} = 'Ready for Pickup')::int`,
      // Every unpaid balance, including jobs released without full payment;
      // matches the receivables report.
      pendingRevenue: sql<number>`coalesce(sum(greatest(${orders.totalAmount} - ${orders.depositAmount}, 0)), 0)`,
    })
    .from(orders)
    .where(isNull(orders.deletedAt));

  const r = rows[0];
  return {
    activeOrders: Number(r.activeOrders) || 0,
    dueToday: Number(r.dueToday) || 0,
    overdueOrders: Number(r.overdueOrders) || 0,
    readyForPickup: Number(r.readyForPickup) || 0,
    pendingRevenue: Number(r.pendingRevenue) || 0,
    totalOrders: Number(r.totalOrders) || 0,
  };
}

/** Web quotes still waiting for a reply (same rule as the board's badge). */
export async function countWaitingWebQuotes(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(orders)
    .where(sql`${orders.deletedAt} IS NULL AND ${orders.status} = 'Pending' AND ${orders.title} LIKE ${`${WEB_QUOTE_PREFIX}%`}`);
  return Number(row?.n) || 0;
}

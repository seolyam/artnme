import { NextResponse, type NextRequest } from "next/server";
import { rejectUnlessCron } from "@/lib/cron-auth";
import { countWaitingWebQuotes, readOrderStats } from "@/lib/order-stats";
import { morningDigestPush } from "@/lib/push/rules";
import { sendStaffPush } from "@/lib/push/send";

export const dynamic = "force-dynamic";

/**
 * 8 AM (Manila) summary pushed to every staff phone with alerts on, Monday to
 * Saturday (see vercel.json). Sends nothing on a day with nothing to report.
 */
export async function GET(request: NextRequest) {
  const rejected = rejectUnlessCron(request.headers.get("authorization"));
  if (rejected) return rejected;

  const [stats, webQuotes] = await Promise.all([readOrderStats(), countWaitingWebQuotes()]);
  const message = morningDigestPush({
    dueToday: stats.dueToday,
    overdue: stats.overdueOrders,
    readyForPickup: stats.readyForPickup,
    webQuotes,
  });
  if (message) await sendStaffPush(message);
  return NextResponse.json({ sent: message !== null });
}

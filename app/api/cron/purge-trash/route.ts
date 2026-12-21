import { NextResponse, type NextRequest } from "next/server";
import { purgeExpiredTrash } from "@/lib/trash";
import { rejectUnlessCron } from "@/lib/cron-auth";

export const dynamic = "force-dynamic";

/**
 * Daily trash purge, called by Vercel Cron (see vercel.json). Vercel sends
 * `Authorization: Bearer $CRON_SECRET`; anything else is turned away, and the
 * route refuses to run at all until the secret is configured.
 */
export async function GET(request: NextRequest) {
  const rejected = rejectUnlessCron(request.headers.get("authorization"));
  if (rejected) return rejected;

  const purged = await purgeExpiredTrash();
  if (purged.length > 0) {
    console.info(`Trash purge removed ${purged.length} order(s): ${purged.map((o) => `#${o.orderNumber}`).join(", ")}`);
  }
  return NextResponse.json({ purged: purged.length });
}

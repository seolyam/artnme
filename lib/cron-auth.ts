import "server-only";

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

/**
 * Vercel Cron sends `Authorization: Bearer $CRON_SECRET`. Returns a response
 * to send back when the request must be turned away, or null to go ahead.
 * Refuses to run at all until the secret is configured.
 */
export function rejectUnlessCron(header: string | null): NextResponse | null {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header ?? "");
  // Constant-time compare, so response timing leaks nothing about the secret.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}

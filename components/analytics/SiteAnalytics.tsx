"use client";

import { Analytics } from "@vercel/analytics/next";
import { redactAnalyticsUrl } from "@/lib/analytics/redact";

/**
 * Vercel Web Analytics (page views, no cookies) for the public site only:
 * the staff portal never renders this. Tracking-link tokens are hidden.
 */
export function SiteAnalytics() {
  return <Analytics beforeSend={(event) => ({ ...event, url: redactAnalyticsUrl(event.url) })} />;
}

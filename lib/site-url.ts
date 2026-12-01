import "server-only";

import { headers } from "next/headers";

/**
 * The site's public origin for links we hand out (tracking pages, invite
 * redirects). NEXT_PUBLIC_SITE_URL wins, then the production domain Vercel
 * provides; only previews and local dev build it from the request, whose
 * Host headers a client controls outside Vercel's edge.
 */
export async function siteOrigin() {
  const fromEnv = process.env.NEXT_PUBLIC_SITE_URL;
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  const prod = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (process.env.VERCEL_ENV === "production" && prod) return `https://${prod}`;
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  if (!host) return "";
  const forwarded = h.get("x-forwarded-proto");
  const proto =
    forwarded === "http" || forwarded === "https"
      ? forwarded
      : /^(localhost|127\.0\.0\.1)(:|$)/.test(host)
        ? "http"
        : "https";
  return `${proto}://${host}`;
}

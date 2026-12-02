import type { NextConfig } from "next";

// Low-risk hardening only (no CSP, so it can't break login or the 3D Studio).
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=31536000" },
];

const nextConfig: NextConfig = {
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      {
        // Always fetch the newest service worker; it can't be cached safely.
        source: "/sw.js",
        headers: [
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self'" },
        ],
      },
    ];
  },
  images: {
    // Order proofs and quote attachments are served from Cloudinary.
    remotePatterns: [{ protocol: "https", hostname: "res.cloudinary.com" }],
  },
  // The staff video guide is read from disk and served to signed-in staff only.
  outputFileTracingIncludes: {
    "/api/staff-guide/[file]": ["./private/videos/**"],
  },
  experimental: {
    // Quote requests and order proofs carry a file. Vercel caps request bodies
    // at 4.5 MB anyway, so files are kept to 4 MB in the browser (lib/upload.ts).
    serverActions: {
      bodySizeLimit: "5mb",
    },
  },
};

export default nextConfig;

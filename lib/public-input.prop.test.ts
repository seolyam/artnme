import * as fc from "fast-check";
import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactAnalyticsUrl } from "./analytics/redact";
import { parseByteRange } from "./byte-range";
import { rejectUnlessCron } from "./cron-auth";
import { SNIFF_BYTES, bytesMatchType, sanitizedSvgUrl, sniffMime } from "./file-sniff";
import { dialable, formatContact, isPhMobile, normalizeContact } from "./phone";
import { isPushEndpoint } from "./push/rules";
import { createThrottle } from "./rate-limit";
import { formatRequestError } from "./request-error";
import { httpsUrl } from "./safe-url";
import { MAX_SHARED_CHARS, sharedText } from "./share-target";
import { siteOrigin } from "./site-url";
import { parseShopDateTime } from "./time";
import { customerSchema, quoteRequestSchema } from "./validators";

let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));
afterEach(() => vi.unstubAllEnvs());

const bytes = (s: string) => new TextEncoder().encode(s);
const token = fc.stringMatching(/^[0-9a-f]{32}$/);

describe("phone numbers", () => {
  it("every way to type a PH mobile becomes the same number (all 100 prefixes)", () => {
    // Exhaustive over prefixes, spellings and separators; the last seven digits
    // only ever meet \d, so one tail stands for all.
    for (let p = 900; p <= 999; p++)
      for (const lead of ["0", "+63", "63", ""])
        for (const sep of ["", " ", "-", ".", ") "]) {
          const typed = ` ${lead}${sep}${p}${sep}123${sep}4567 `;
          const stored = `0${p}1234567`;
          if (normalizeContact(typed) !== stored) expect.fail(typed);
          expect(isPhMobile(typed)).toBe(true);
          expect(normalizeContact(formatContact(typed))).toBe(stored);
          expect(normalizeContact(dialable(typed))).toBe(stored);
        }
  });

  it("saving a contact again never changes it", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.string(), fc.string({ unit: "binary" }), fc.stringMatching(/^[+()0-9 .-]{0,18}$/)), (v) => {
        const once = normalizeContact(v);
        expect(normalizeContact(once)).toBe(once);
      }),
      { numRuns: 5000 },
    );
  });
});

describe("byte ranges, every request for files of 0-8 bytes", () => {
  it("stays inside the file and the chunk cap, and a player that keeps asking gets every byte once", () => {
    const pos = ["", ...Array.from({ length: 11 }, (_, i) => String(i))];
    for (let size = 0; size <= 8; size++)
      for (let cap = 1; cap <= 9; cap++) {
        for (const a of pos)
          for (const b of pos) {
            const r = parseByteRange(`bytes=${a}-${b}`, size, cap);
            if (r === null || r === "unsatisfiable") continue;
            const ok = 0 <= r.start && r.start <= r.end && r.end < size && r.end - r.start < cap;
            if (!ok) expect.fail(`bytes=${a}-${b} of ${size}, cap ${cap}`);
          }
        const got: number[] = [];
        for (let at = 0; ; ) {
          const r = parseByteRange(`bytes=${at}-`, size, cap);
          if (r === null || r === "unsatisfiable") break;
          for (let i = r.start; i <= r.end; i++) got.push(i);
          at = r.end + 1;
        }
        expect(got).toEqual(Array.from({ length: size }, (_, i) => i));
      }
  });
});

const SAMPLES: Record<string, Uint8Array[]> = {
  "image/png": [new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
  "image/jpeg": [new Uint8Array([0xff, 0xd8, 0xff])],
  "image/gif": [bytes("GIF87a"), bytes("GIF89a")],
  "image/webp": [bytes("RIFF\0\0\0\0WEBP")],
  "application/pdf": [bytes("%PDF-")],
  "image/heic": ["heic", "heix", "mif1"].map((b) => bytes(`\0\0\0\x18ftyp${b}`)),
  "image/svg+xml": [bytes("<svg>"), bytes("<svg ")],
};

describe("uploads are what they claim to be", () => {
  it("each signature matches its own type only, and no cut-off signature matches anything", () => {
    for (const [type, samples] of Object.entries(SAMPLES))
      for (const s of samples) {
        for (const claimed of [...Object.keys(SAMPLES), "text/html", ""]) expect(bytesMatchType(s, claimed)).toBe(claimed === type);
        for (let n = 0; n < s.length; n++) expect(sniffMime(s.slice(0, n))).toBeNull();
      }
  });

  it("an SVG is recognised behind any prolog that fits the sniffed bytes; other markup never is", async () => {
    const filler = fc.stringMatching(/^[a-z ]{0,600}$/);
    const preamble = fc.array(
      fc.oneof(
        filler.map((s) => `<?xml ${s}?>`),
        filler.map((s) => `<!-- ${s} -->\n`),
        filler.map((s) => `<!DOCTYPE svg PUBLIC "x" [<!ENTITY ns "${s}">]>`),
      ),
      { maxLength: 5 },
    );
    await fc.assert(
      fc.property(preamble, fc.constantFrom("<html>", "<script>", "<svgx>", "<!DOCTYPE html>", "alert(1)"), (parts, other) => {
        const head = parts.join("");
        expect(sniffMime(bytes(head + "<svg>").slice(0, SNIFF_BYTES))).toBe("image/svg+xml");
        expect(sniffMime(bytes(head + other + "<svg>"))).toBeNull();
      }),
      { numRuns: 500 },
    );
  });

  it("every stored SVG link is sanitized, once", async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9_]{1,20}$/), fc.constantFrom("svg", "SVG", "png", "pdf"), (name, ext) => {
        const url = `https://res.cloudinary.com/shop/image/upload/v1/quotes/${name}.${ext}`;
        const safe = sanitizedSvgUrl(url);
        expect(safe.includes("/image/upload/fl_sanitize/")).toBe(/svg/i.test(ext));
        expect(sanitizedSvgUrl(safe)).toBe(safe);
      }),
    );
  });
});

describe("links and push endpoints", () => {
  const scheme = fc.constantFrom("javascript:", "JaVaScRiPt:", "\tjavascript:", "java\nscript:", "data:text/html,", "http://", "vbscript:", "//", "blob:https://", "");

  it("only https links are stored or opened", async () => {
    await fc.assert(
      fc.property(scheme, fc.oneof(fc.string(), fc.webUrl().map((u) => u.replace(/^https?:\/\//, ""))), (s, rest) => {
        const link = s + rest;
        fc.pre(!/^\s*https:/i.test(link) && link !== "");
        expect(httpsUrl(link)).toBeNull();
        expect(customerSchema.safeParse({ name: "Ana", fbMessengerLink: link }).success).toBe(false);
      }),
      { numRuns: 2000 },
    );
  });

  it("the server only ever POSTs to a browser push service", async () => {
    const real = fc.constantFrom("fcm.googleapis.com", "web.push.apple.com", "updates.push.services.mozilla.com", "sg2p.notify.windows.com");
    const evil = fc.domain().filter((d) => !/(googleapis|apple|mozilla|windows)\.com$/.test(d));
    await fc.assert(
      fc.property(real, evil, fc.webPath(), (host, bad, path) => {
        expect(isPushEndpoint(`https://${host}${path}`)).toBe(true);
        for (const url of [`https://${bad}${path}`, `https://${host}.${bad}${path}`, `https://${host}@${bad}${path}`, `https://${bad}/${host}`, `https://${bad}?${host}`, `https://${bad}#.push.apple.com`, `http://${host}${path}`, `https://${host}:444${path}`])
          if (isPushEndpoint(url)) expect.fail(url);
      }),
      { numRuns: 1000 },
    );
  });

  it("production links never use a host the request supplied", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "shop.example");
    await fc.assert(
      fc.asyncProperty(fc.domain(), fc.constantFrom("http", "https", "javascript"), async (host, proto) => {
        requestHeaders = new Headers({ host, "x-forwarded-host": host, "x-forwarded-proto": proto });
        expect(await siteOrigin()).toBe("https://shop.example");
      }),
    );
    vi.stubEnv("VERCEL_ENV", "preview");
    requestHeaders = new Headers({ host: "p.example", "x-forwarded-proto": "javascript" });
    expect(await siteOrigin()).toBe("https://p.example");
  });

  it("a blank NEXT_PUBLIC_SITE_URL (as in .env.example) still gives absolute sitemap links", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    vi.resetModules();
    const seo = await import("./seo");
    for (const page of seo.PUBLIC_PAGES) expect(seo.absoluteUrl(page)).toMatch(/^https:\/\/[^/]+/);
  });
});

describe("private data stays out of logs and analytics", () => {
  it("analytics never sees a tracking token, and other pages are untouched", async () => {
    await fc.assert(
      fc.property(token, fc.constantFrom("", "/", "?utm=1", "#x", "/print?a=b"), fc.webPath(), (t, tail, path) => {
        const out = redactAnalyticsUrl(`https://shop.example/track/${t}${tail}`);
        expect(out).toBe(`https://shop.example/track/[token]${tail}`);
        expect(redactAnalyticsUrl(out)).toBe(out);
        const other = `https://shop.example/quote${path}`;
        if (!other.includes("/track/")) expect(redactAnalyticsUrl(other)).toBe(other);
      }),
    );
  });

  it("an error log line never holds the path, query, headers or a failed query's values", async () => {
    await fc.assert(
      fc.property(token, fc.emailAddress(), fc.string(), (t, email, sql) => {
        fc.pre(!sql.includes(t) && !sql.includes(email));
        const request = { path: `/track/${t}?e=${email}`, method: "GET", headers: { cookie: t, referer: email } };
        const context = { routerKind: "App Router", routePath: "/(public)/track/[token]", routeType: "render", renderSource: "react-server-components", revalidateReason: undefined } as const;
        for (const err of [new Error("boom"), new DrizzleQueryError(`select ${sql}`, [t, email], new Error("timeout"))]) {
          const line = JSON.stringify(formatRequestError(err, request, context));
          expect(line).not.toContain(t);
          expect(line).not.toContain(JSON.stringify(email).slice(1, -1));
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe("cron secret", () => {
  it("only the exact bearer secret gets through, and nothing does until one is set", async () => {
    const secret = fc.string({ minLength: 1 });
    await fc.assert(
      fc.property(secret, fc.oneof(fc.constant(null), fc.string(), fc.string().map((s) => `Bearer ${s}`)), (s, header) => {
        vi.stubEnv("CRON_SECRET", s);
        expect(rejectUnlessCron(`Bearer ${s}`)).toBeNull();
        for (const h of [header, s, `Bearer ${s} `, `Bearer ${s.slice(1)}`]) if (h !== `Bearer ${s}`) expect(rejectUnlessCron(h)?.status).toBe(401);
        vi.stubEnv("CRON_SECRET", "");
        for (const h of [header, "Bearer ", "Bearer undefined"]) expect(rejectUnlessCron(h)?.status).toBe(503);
      }),
      { numRuns: 500 },
    );
  });
});

describe("throttle, shared text and quote fields", () => {
  it("lets at most max hits per key through in any window", async () => {
    await fc.assert(
      fc.property(fc.array(fc.tuple(fc.constantFrom("a", "b"), fc.nat(40)), { maxLength: 80 }), fc.integer({ min: 1, max: 5 }), (hits, max) => {
        let t = 0;
        const throttle = createThrottle({ windowMs: 100, max, now: () => t });
        const passed: Record<string, number[]> = { a: [], b: [] };
        for (const [key, gap] of hits) {
          t += gap;
          const inWindow = passed[key].filter((at) => t - at < 100).length;
          expect(throttle.hit(key)).toBe(inWindow >= max);
          if (inWindow < max) passed[key].push(t);
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("shared text keeps every part, without repeats, within the limit", async () => {
    const v = fc.oneof(fc.string(), fc.constantFrom("Order", "Order 12 shirts", "https://m.me/x"), fc.constant(undefined), fc.constant(["x"]));
    await fc.assert(
      fc.property(v, v, v, (title, text, url) => {
        const out = sharedText({ title, text, url });
        expect(out.length).toBeLessThanOrEqual(MAX_SHARED_CHARS);
        for (const p of [title, text, url]) if (typeof p === "string") expect(out).toContain(p.trim());
      }),
    );
    expect(sharedText({ text: "x".repeat(MAX_SHARED_CHARS + 1) })).toHaveLength(MAX_SHARED_CHARS);
  });

  it("a needed-by date the quote form accepts is one the shop can store", async () => {
    const base = { name: "Ana Cruz", contact: "09171234567", email: "a@b.co", product: "Mug", quantity: 1 };
    const date = fc.oneof(fc.constantFrom("1", "2026", "Dec 25, 2026", "12/25/2026", "2026-12-25", "2026-12-25T10:00", "Fri"), fc.string(), fc.date({ noInvalidDate: true }).map(String));
    await fc.assert(
      fc.property(date, (neededBy) => {
        if (neededBy && quoteRequestSchema.safeParse({ ...base, neededBy }).success) expect(parseShopDateTime(neededBy)).not.toBeNull();
      }),
      { numRuns: 2000 },
    );
  });
});

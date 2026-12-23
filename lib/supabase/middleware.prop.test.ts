import { AuthRetryableFetchError } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Every state the proxy can meet (3 pages x 4 cookie jars x 5 answers from
// Supabase x refreshed or not): exhaustive over that model.

type Answer = "user" | "none" | "offline" | "throws" | "hangs";
const h = vi.hoisted(() => ({ answer: "user" as string, refresh: false }));
vi.mock("@supabase/ssr", () => ({
  createServerClient: (_u: string, _k: string, opts: { cookies: { setAll: (c: object[]) => void } }) => ({
    auth: {
      getUser: async () => {
        if (h.refresh) opts.cookies.setAll([{ name: "sb-x-auth-token", value: "rotated", options: { path: "/" } }]);
        if (h.answer === "user") return { data: { user: { id: "u" } }, error: null };
        if (h.answer === "none") return { data: { user: null }, error: new Error("no session") };
        if (h.answer === "offline") return { data: { user: null }, error: new AuthRetryableFetchError("offline", 0) };
        if (h.answer === "throws") throw new Error("boom");
        return new Promise(() => {});
      },
    },
  }),
}));

import { updateSession } from "./middleware";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function visit(path: string, cookies: string[]) {
  const request = new NextRequest(`https://shop.test${path}`, { headers: { cookie: cookies.map((c) => `${c}=v`).join("; ") } });
  const pending = updateSession(request);
  await vi.advanceTimersByTimeAsync(13_000);
  const response = await pending;
  const location = response.headers.get("location");
  return { to: location ? new URL(location) : null, response };
}

it("never loops, never bounces anyone without a definite answer, and keeps a rotated session cookie", async () => {
  for (const path of ["/dashboard", "/dashboard/orders?due=today", "/login"])
    for (const cookies of [[], ["theme"], ["sb-x-auth-token"], ["sb-x-auth-token.0", "sb-x-auth-token.1"]])
      for (const answer of ["user", "none", "offline", "throws", "hangs"] satisfies Answer[])
        for (const refresh of [false, true]) {
          Object.assign(h, { answer, refresh });
          const at = `${path} [${cookies}] ${answer} refresh=${refresh}`;
          const session = cookies.some((c) => c.startsWith("sb-"));
          const { to, response } = await visit(path, cookies);

          const signedOut = !session || answer === "none";
          const want = path !== "/login" ? (signedOut ? "/login" : null) : session && answer === "user" ? "/dashboard" : null;
          expect(to?.pathname ?? null, at).toBe(want);
          if (to) {
            const next = await visit(to.pathname + to.search, cookies);
            expect(next.to, `${at}: second redirect`).toBeNull();
          }
          if (session && refresh) expect(response.cookies.get("sb-x-auth-token")?.value, at).toBe("rotated");
        }
}, 60_000);

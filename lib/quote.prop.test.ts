import * as fc from "fast-check";
import { beforeEach, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";

// The public quote form against an in-process Postgres; email and push are faked.

const h = vi.hoisted(() => ({ ip: 0, tracked: [] as string[] }));
vi.mock("@/db", async () => ({ db: await (await import("./test-db")).createTestDb() }));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, unstable_cache: (fn: unknown) => fn }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": `10.0.0.${h.ip++}` }) }));
vi.mock("@/lib/cloudinary", () => ({ uploadQuoteAttachment: async () => "https://res.cloudinary.com/x/image/upload/a.png" }));
vi.mock("@/lib/quote-notify", () => ({ notifyQuoteRequest: async () => {} }));
vi.mock("@/lib/push/send", () => ({ sendStaffPush: async () => {} }));
vi.mock("@/lib/order-notify", () => ({ sendTrackingEmail: async (to: string) => void h.tracked.push(to) }));

import { db } from "@/db";
import { submitQuote } from "@/app/actions/quotes";
import { toShopInputValue } from "@/lib/time";

const pg = (db as unknown as { $client: PGlite }).$client;
const rows = async (sql: string) => (await pg.query<Record<string, unknown>>(sql)).rows;
const submit = (fields: Record<string, string | File>) => {
  const form = new FormData();
  const all = { name: "Ana Cruz", contact: "09171234567", email: "a@b.co", product: "Mug", quantity: "5", ...fields };
  for (const [k, v] of Object.entries(all)) form.set(k, v);
  return submitQuote({ status: "idle" }, form);
};

beforeEach(async () => {
  h.tracked.length = 0;
  await pg.exec("TRUNCATE customers, orders CASCADE");
}, 60_000);

it("never changes or duplicates a returning customer, and mails the tracking link only to the address typed", async () => {
  const phone = fc.stringMatching(/^9[0-9]{9}$/);
  await fc.assert(
    fc.asyncProperty(phone, fc.constantFrom("0", "+63", "63", "+63 "), fc.constantFrom("", " ", "-"), async (n, lead, sep) => {
      await pg.exec("TRUNCATE customers, orders CASCADE");
      h.tracked.length = 0;
      await pg.query("INSERT INTO customers (name, contact_number, email) VALUES ('Real', $1, NULL)", [`0${n}`]);
      const before = await rows("SELECT * FROM customers");
      const contact = `${lead}${n.slice(0, 3)}${sep}${n.slice(3, 6)}${sep}${n.slice(6)}`;
      expect(await submit({ contact, email: "attacker@evil.example" })).toMatchObject({ status: "success" });
      expect(await rows("SELECT * FROM customers")).toEqual(before);
      expect(await rows("SELECT id FROM orders")).toHaveLength(1);
      expect(h.tracked).toEqual(["attacker@evil.example"]);
    }),
    { numRuns: 60 },
  );
}, 60_000);

it("stores the needed-by day the customer picked, on the shop's calendar", async () => {
  const days = Array.from({ length: 60 }, (_, i) => new Date(Date.UTC(2027, 1, 1) + i * 86_400_000).toISOString().slice(0, 10));
  for (const neededBy of days) {
    await pg.exec("TRUNCATE customers, orders CASCADE");
    expect(await submit({ neededBy })).toMatchObject({ status: "success" });
    const [order] = await rows("SELECT due_date FROM orders");
    expect(toShopInputValue(order.due_date as Date)).toBe(`${neededBy}T17:00`);
  }
}, 60_000);

it("accepts an SVG whose prolog is longer than 1 KB (Illustrator), and refuses HTML named as one", async () => {
  const svg = `<?xml version="1.0"?><!-- ${"x".repeat(2000)} --><svg xmlns="http://www.w3.org/2000/svg"/>`;
  const file = (body: string) => new File([body], "logo.svg", { type: "image/svg+xml" });
  expect(await submit({ attachment: file(svg) })).toMatchObject({ status: "success" });
  expect(await submit({ attachment: file("<html><script>1</script></html>") })).toMatchObject({ status: "error" });
});

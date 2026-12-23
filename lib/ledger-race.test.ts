import * as fc from "fast-check";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/db/schema";
import type { OrderFormValues } from "@/lib/validators";

// Staff working on the same order at the same moment, through the app's own
// database client on a real Postgres server (PGlite has a single connection,
// so ledger.prop.test.ts can't race). Skipped unless TEST_DATABASE_URL is set;
// CI sets it. The database is WIPED, so only a local server is accepted.

const ADMIN = "00000000-0000-4000-8000-00000000000a";
const BEN = "00000000-0000-4000-8000-00000000000b";
const CUSTOMER = "00000000-0000-4000-8000-0000000000c1";

const caller = vi.hoisted(() => ({ id: "00000000-0000-4000-8000-00000000000a", ip: 0 }));

const url = vi.hoisted(() => {
  const value = process.env.TEST_DATABASE_URL;
  if (value && !["localhost", "127.0.0.1"].includes(new URL(value).hostname)) {
    throw new Error("TEST_DATABASE_URL must be a local throwaway database");
  }
  // Never fall back to a real DATABASE_URL.
  process.env.DATABASE_URL = value ?? "postgres://unused@127.0.0.1:1/unused";
  return value;
});
vi.mock("@/lib/auth", () => {
  // Always an admin: the races below start after everyone passed this check.
  const session = async () => {
    const id = caller.id;
    return { user: { id }, profile: { id, role: "admin" } };
  };
  return { getSessionProfile: session, requireAdmin: session, requireAuth: async () => (await session()).user };
});
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/site-url", () => ({ siteOrigin: async () => "https://shop.test" }));
vi.mock("@/lib/order-notify", () => ({ customerEmailOf: () => null, sendTrackingEmail: async () => false }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": `10.0.0.${caller.ip++}` }) }));
vi.mock("@/lib/cloudinary", () => ({ uploadQuoteAttachment: async () => null }));
vi.mock("@/lib/quote-notify", () => ({ notifyQuoteRequest: async () => {} }));
vi.mock("@/lib/push/send", () => ({ sendStaffPush: async () => {} }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({}) }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ auth: { admin: { updateUserById: async () => ({ error: null }) } } }),
}));

import * as act from "@/app/actions/orders";
import { submitQuote } from "@/app/actions/quotes";
import { setStaffActive, setStaffRole } from "@/app/actions/staff";

const form = (over: Partial<OrderFormValues>): OrderFormValues => ({
  customerId: CUSTOMER,
  title: "Job",
  status: "Pending",
  totalAmount: 100,
  depositAmount: 0,
  items: [{ productType: "Mug", quantity: 1, unitPrice: 100 }],
  ...over,
});
const accepted = (results: { error?: string | null }[]) => results.filter((r) => !r.error).length;

describe.skipIf(!url)("two people on one order at once (real Postgres)", () => {
  let sql: postgres.Sql;

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    const kit = await import("drizzle-kit/api");
    await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    for (const s of await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema))) await sql.unsafe(s);
    await sql`INSERT INTO profiles (id, full_name, role) VALUES (${ADMIN}, 'Admin', 'admin')`;
    await sql`INSERT INTO customers (id, name) VALUES (${CUSTOMER}, 'One')`;
  }, 60_000);
  afterAll(() => sql?.end());

  const newOrder = async (paid: number) => {
    const { data, error } = await act.createOrder(form({ depositAmount: paid }));
    if (!data) throw new Error(error ?? "no order");
    return data.id;
  };
  const read = async (id: string) => {
    const [o] = await sql`SELECT deposit_amount::float AS paid, total_amount::float AS total FROM orders WHERE id = ${id}`;
    const ledger = await sql`SELECT id, amount::float AS amount, voids_payment_id AS voids FROM payments WHERE order_id = ${id}`;
    return { paid: o.paid as number, total: o.total as number, ledger };
  };

  it("lets only one cashier take the last balance", async () => {
    for (let round = 0; round < 15; round++) {
      const id = await newOrder(40);
      const results = await Promise.all(Array.from({ length: 6 }, () => act.recordDeposit(id, 60)));
      expect(accepted(results)).toBe(1);
      const { paid, ledger } = await read(id);
      expect([paid, ledger.length]).toEqual([100, 2]);
    }
  }, 60_000);

  it("releases an order, and voids a payment, only once", async () => {
    for (let round = 0; round < 15; round++) {
      const id = await newOrder(40);
      expect(accepted(await Promise.all(Array.from({ length: 6 }, () => act.settleAndComplete(id))))).toBe(1);
      const [first] = (await read(id)).ledger;
      expect(accepted(await Promise.all(Array.from({ length: 6 }, () => act.voidPayment(first.id, "typed twice"))))).toBe(1);
      const { paid, ledger } = await read(id);
      expect(paid).toBe(100 - first.amount);
      expect(ledger).toHaveLength(3);
    }
  }, 60_000);

  it("keeps paid equal to the ledger whatever happens at the same time", async () => {
    const amount = fc.integer({ min: 1, max: 100 });
    const op = fc.oneof(
      { weight: 4, arbitrary: fc.record({ t: fc.constant("pay" as const), amount }) },
      { weight: 2, arbitrary: fc.record({ t: fc.constant("correct" as const), amount }) },
      { weight: 3, arbitrary: fc.record({ t: fc.constantFrom("settle" as const, "void" as const, "save" as const, "trash" as const) }) },
    );
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 100 }), fc.array(op, { minLength: 2, maxLength: 7 }), async (start, ops) => {
        const id = await newOrder(start);
        const [first] = (await read(id)).ledger;
        const run = (x: (typeof ops)[number]): Promise<unknown> => {
          if (x.t === "pay") return act.recordDeposit(id, x.amount);
          if (x.t === "correct") return act.updateOrder(id, form({ depositAmount: x.amount }), { paidAtLoad: start });
          if (x.t === "save") return act.updateOrder(id, form({ title: "Renamed", depositAmount: start }), { paidAtLoad: start });
          if (x.t === "settle") return act.settleAndComplete(id);
          if (x.t === "void") return act.voidPayment(first.id, "typed twice");
          return act.deleteOrder(id);
        };
        await Promise.all(ops.map(run)); // a deadlock would reject here
        const { paid, total, ledger } = await read(id);
        expect(ledger.reduce((s, p) => s + Math.round(p.amount * 100), 0)).toBe(Math.round(paid * 100));
        expect(paid).toBeGreaterThanOrEqual(0);
        expect(paid).toBeLessThanOrEqual(total);
        expect(ledger.filter((p) => p.voids === first.id).length).toBeLessThanOrEqual(1);
      }),
      { numRuns: 150 },
    );
  }, 120_000);

  const as = <T>(id: string, run: () => T) => {
    caller.id = id;
    try {
      return run();
    } finally {
      caller.id = ADMIN;
    }
  };
  const resetStaff = () => sql`
    INSERT INTO profiles (id, full_name, role) VALUES (${ADMIN}, 'Admin', 'admin'), (${BEN}, 'Ben', 'admin')
    ON CONFLICT (id) DO UPDATE SET role = 'admin', deactivated_at = NULL`;

  it("always leaves an active admin when two admins remove each other", async () => {
    for (let round = 0; round < 20; round++) {
      await resetStaff();
      const remove = (id: string) => (round % 2 ? setStaffRole(id, "staff") : setStaffActive(id, false));
      await Promise.all([as(ADMIN, () => remove(BEN)), as(BEN, () => remove(ADMIN))]);
      const left = await sql`SELECT id FROM profiles WHERE role = 'admin' AND deactivated_at IS NULL`;
      expect(left).toHaveLength(1);
    }
    await resetStaff();
  }, 60_000);

  it("never leaves an open job with a deactivated account, and never deadlocks", async () => {
    for (let round = 0; round < 40; round++) {
      await resetStaff();
      // One job each: open and unowned, open, finished, and in the trash (the last three are Ben's).
      const [free, open, done, trashed] = await Promise.all([0, 0, 0, 0].map((paid) => newOrder(paid)));
      await sql`UPDATE orders SET assigned_to = NULL WHERE id = ${free}`;
      await sql`UPDATE orders SET assigned_to = ${BEN} WHERE id IN ${sql([open, done, trashed])}`;
      await sql`UPDATE orders SET status = 'Completed' WHERE id = ${done}`;
      await sql`UPDATE orders SET deleted_at = now() WHERE id = ${trashed}`;
      await Promise.all([
        act.assignOrder(free, BEN),
        act.updateOrderStatus({ orderId: open, status: "Printing" }),
        round % 2
          ? act.updateOrderStatus({ orderId: done, status: "Printing" })
          : act.updateOrder(done, form({ status: "Printing" })),
        act.restoreOrder(trashed),
        as(BEN, () => act.createOrder(form({}))),
        setStaffActive(BEN, false),
      ]);
      const stuck = await sql`SELECT status FROM orders WHERE assigned_to = ${BEN} AND status <> 'Completed' AND deleted_at IS NULL`;
      expect(stuck).toHaveLength(0);
    }
    await resetStaff();
  }, 60_000);

  it("creates one customer when the same new phone number sends several quotes at once", async () => {
    for (let round = 0; round < 10; round++) {
      const n = `91700000${String(round).padStart(2, "0")}`;
      const quote = (contact: string) => {
        const data = new FormData();
        for (const [k, v] of Object.entries({ name: "Ana Cruz", contact, email: "a@b.co", product: "Mug", quantity: "5" })) data.set(k, v);
        return submitQuote({ status: "idle" }, data);
      };
      const results = await Promise.all([`0${n}`, `+63${n}`, `63${n}`, `0${n}`].map(quote));
      expect(results.map((r) => r.status)).toEqual(Array(4).fill("success"));
      expect(await sql`SELECT id FROM customers WHERE contact_number = ${`0${n}`}`).toHaveLength(1);
    }
  }, 60_000);
});

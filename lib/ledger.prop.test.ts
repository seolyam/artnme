import * as fc from "fast-check";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { OrderFormValues } from "@/lib/validators";

// Runs the real order actions against an in-process Postgres (PGlite) built
// from db/schema.ts. Only auth, cache revalidation and outbound email are
// faked. PGlite has one connection, so races are not covered here: the row
// locks (.for("update")) in app/actions/orders.ts are argued, not tested.

const ADMIN = "00000000-0000-4000-8000-00000000000a";
const STAFF = "00000000-0000-4000-8000-00000000000b";
const GONE = "00000000-0000-4000-8000-00000000000c";
const NOBODY = "00000000-0000-4000-8000-0000000000ff";

const h = vi.hoisted(() => ({ admin: true, dateParams: [] as string[] }));

vi.mock("@/db", async () => ({
  db: await (await import("./test-db")).createTestDb((query, params) => {
    if (params.some((p) => p instanceof Date)) h.dateParams.push(query);
  }),
}));
vi.mock("@/lib/auth", () => {
  const session = async () => {
    const user = { id: h.admin ? ADMIN : STAFF };
    return { user, profile: { ...user, role: h.admin ? "admin" : "staff" } };
  };
  return {
    getSessionProfile: session,
    requireAuth: async () => (await session()).user,
    requireAdmin: async () => {
      if (!h.admin) throw new Error("Unauthorized");
      return session();
    },
  };
});
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/site-url", () => ({ siteOrigin: async () => "https://shop.test" }));
vi.mock("@/lib/order-notify", () => ({ customerEmailOf: () => null, sendTrackingEmail: async () => false }));

import { db } from "@/db";
import * as act from "@/app/actions/orders";
import { deleteCustomer, getCustomersWithOrderCount } from "@/app/actions/customers";
import { getProductTypeBreakdown, getTopCustomers } from "@/app/actions/analytics";
import { getDailyMoney, getRangeReport, getReceivables } from "@/app/actions/reports";
import { findCustomerByContact } from "@/lib/customer-match";
import { roundMoney } from "@/lib/money";
import { purgeExpiredTrash } from "@/lib/trash";
import { ORDER_STATUSES } from "@/db/schema";

const pg = (db as unknown as { $client: PGlite }).$client;
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;
const cents = (v: unknown) => Math.round(Number(v) * 100);

type Row = Record<string, unknown> & { id: string; order_id: string };
type Snapshot = Record<"orders" | "payments" | "order_events" | "order_items", Row[]>;
async function snapshot(): Promise<Snapshot> {
  const [r] = await rows<{ s: Snapshot }>(
    `SELECT json_build_object(${["orders", "payments", "order_events", "order_items"]
      .map((t) => `'${t}', (SELECT coalesce(json_agg(t ORDER BY t.id), '[]') FROM ${t} t)`)
      .join(",")}) AS s`,
  );
  return r.s;
}

const CUSTOMERS = ["00000000-0000-4000-8000-0000000000c1", "00000000-0000-4000-8000-0000000000c2"];
async function reset() {
  h.admin = true;
  h.dateParams.length = 0;
  await pg.exec(`TRUNCATE customers, orders, payments, order_events, order_items, profiles CASCADE;
    INSERT INTO profiles (id, full_name, role, deactivated_at) VALUES
      ('${ADMIN}', 'Admin', 'admin', NULL), ('${STAFF}', 'Staff', 'staff', NULL), ('${GONE}', 'Gone', 'staff', now());
    INSERT INTO customers (id, name) VALUES ('${CUSTOMERS[0]}', 'One'), ('${CUSTOMERS[1]}', 'Two');`);
}

const form = (over: Partial<OrderFormValues> = {}): OrderFormValues => ({
  customerId: CUSTOMERS[0],
  title: "Job",
  status: "Pending",
  totalAmount: 100,
  depositAmount: 0,
  items: [{ productType: "Mug", quantity: 1, unitPrice: 100 }],
  ...over,
});
/** Actions refuse either by returning an error or by throwing. */
const ok = async (p: Promise<unknown>) => {
  const r = (await p) as { error?: string | null };
  return !r.error;
};

beforeAll(async () => void (await snapshot()), 60_000);
beforeEach(reset);

// ── Stateful model ──────────────────────────────────────────────────────────

const money = fc.oneof(fc.constantFrom(0, 1, 2, 5, 6, 10_000), fc.nat(20_000));
const who = { admin: fc.boolean(), o: fc.nat(5) };
const status = fc.constantFrom(...ORDER_STATUSES);
const op = fc.oneof(
  { weight: 3, arbitrary: fc.record({ ...who, t: fc.constant("create" as const), total: money, paid: money, c: fc.nat(1) }) },
  {
    weight: 4,
    // stale: which earlier reading of "paid" the form was opened with; paid null = untouched
    arbitrary: fc.record({ ...who, t: fc.constant("edit" as const), total: fc.option(money), paid: fc.option(money), stale: fc.nat(3), status }),
  },
  { weight: 5, arbitrary: fc.record({ ...who, t: fc.constant("pay" as const), amount: money }) },
  { weight: 2, arbitrary: fc.record({ ...who, t: fc.constant("settle" as const) }) },
  { weight: 4, arbitrary: fc.record({ ...who, t: fc.constant("void" as const), p: fc.nat(9) }) },
  { weight: 2, arbitrary: fc.record({ ...who, t: fc.constant("status" as const), status }) },
  { weight: 1, arbitrary: fc.record({ ...who, t: fc.constant("assign" as const), to: fc.constantFrom(null, ADMIN, STAFF, GONE) }) },
  {
    weight: 4,
    arbitrary: fc.record({ ...who, t: fc.constantFrom("note" as const, "trash" as const, "restore" as const, "purge" as const, "empty" as const, "dropCustomer" as const) }),
  },
);
type Model = { total: number; paid: number; readings: number[]; status: string; trashed: boolean; customer: string };

describe("order ledger (real actions on Postgres)", () => {
  it("keeps paid = ledger, 0 ≤ paid ≤ total, an append-only ledger, frozen trash and a full audit trail", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 4, maxLength: 25 }), async (ops) => {
          await reset();
          const model = new Map<string, Model>();
          const dropped = new Set<string>();
          let before = await snapshot();
          for (const x of ops) {
            h.admin = x.admin;
            const ids = [...model.keys(), NOBODY];
            const id = ids[x.o % ids.length];
            const m = model.get(id);
            const live = !!m && !m.trashed;
            let expected = false;
            let accepted = false;
            let quiet = false; // accepted, but legitimately writes no audit line

            if (x.t === "create") {
              const customerId = CUSTOMERS[x.c];
              if (dropped.has(customerId)) continue;
              const r = await act.createOrder(form({ customerId, totalAmount: x.total / 100, depositAmount: x.paid / 100 }));
              accepted = !r.error;
              expected = x.paid <= x.total;
              if (r.data) model.set(r.data.id, { total: x.total, paid: x.paid, readings: [x.paid], status: "Pending", trashed: false, customer: customerId });
            } else if (x.t === "edit") {
              const loaded = m ? m.readings[Math.max(0, m.readings.length - 1 - x.stale)] : 0;
              const submitted = x.paid ?? loaded;
              const total = x.total ?? m?.total ?? 0;
              const corrects = submitted !== loaded;
              const paid = corrects ? submitted : (m?.paid ?? 0);
              expected = live && (!corrects || (x.admin && loaded === m!.paid)) && paid <= total;
              const data = form({ customerId: m?.customer, status: x.status, totalAmount: total / 100, depositAmount: submitted / 100 });
              accepted = await ok(act.updateOrder(id, data, { paidAtLoad: loaded / 100 }));
              if (accepted && m) Object.assign(m, { total, paid, status: x.status });
            } else if (x.t === "pay") {
              expected = live && x.amount > 0 && m!.paid + x.amount <= m!.total;
              accepted = await ok(act.recordDeposit(id, x.amount / 100, { method: "GCash" }));
              if (accepted && m) m.paid += x.amount;
            } else if (x.t === "settle") {
              expected = live && m!.status !== "Completed";
              accepted = await ok(act.settleAndComplete(id));
              if (accepted && m) Object.assign(m, { paid: m.total, status: "Completed" });
            } else if (x.t === "void") {
              const p = before.payments[x.p % Math.max(1, before.payments.length)];
              const owner = p && model.get(p.order_id);
              const paid = owner ? owner.paid - cents(p.amount) : 0;
              const voided = !!p && before.payments.some((q) => q.voids_payment_id === p.id);
              expected = !!owner && x.admin && !owner.trashed && !p.voids_payment_id && !voided && paid >= 0 && paid <= owner.total;
              accepted = await ok(act.voidPayment(p?.id ?? NOBODY, "typed twice"));
              if (accepted && owner) owner.paid = paid;
            } else if (x.t === "status") {
              expected = live;
              quiet = m?.status === x.status;
              accepted = await ok(act.updateOrderStatus({ orderId: id, status: x.status }));
              if (accepted && m) m.status = x.status;
            } else if (x.t === "assign") {
              expected = live && x.to !== GONE;
              accepted = await ok(act.assignOrder(id, x.to));
            } else if (x.t === "note") {
              expected = live;
              accepted = await ok(act.addOrderNote(id, "call first"));
            } else if (x.t === "trash" || x.t === "restore") {
              expected = !!m && x.admin && m.trashed === (x.t === "restore");
              accepted = await ok(x.t === "trash" ? act.deleteOrder(id) : act.restoreOrder(id));
              if (accepted && m) m.trashed = x.t === "trash";
            } else if (x.t === "purge") {
              expected = !!m && x.admin && m.trashed;
              quiet = true;
              accepted = await ok(act.permanentlyDeleteOrder(id));
              if (accepted) model.delete(id);
            } else if (x.t === "empty") {
              expected = x.admin;
              quiet = true;
              accepted = await ok(act.emptyTrash());
              if (accepted) for (const [k, v] of model) if (v.trashed) model.delete(k);
            } else {
              const customer = CUSTOMERS[x.o % 2];
              expected = x.admin && ![...model.values()].some((v) => v.customer === customer);
              quiet = true;
              accepted = await ok(deleteCustomer(customer));
              if (accepted) dropped.add(customer);
            }

            const after = await snapshot();
            expect(accepted, `${x.t} accepted`).toBe(expected);
            // A refusal leaves no trace.
            if (!accepted) expect(after).toEqual(before);

            // Stored state is exactly the model, and paid is the sum of the ledger.
            expect(after.orders.map((o) => o.id).sort()).toEqual([...model.keys()].sort());
            for (const o of after.orders) {
              const want = model.get(o.id)!;
              const ledger = after.payments.filter((p) => p.order_id === o.id);
              expect([cents(o.deposit_amount), cents(o.total_amount), o.status, o.deleted_at !== null]).toEqual([want.paid, want.total, want.status, want.trashed]);
              expect(ledger.reduce((s, p) => s + cents(p.amount), 0)).toBe(want.paid);
              expect(want.paid).toBeGreaterThanOrEqual(0);
              expect(want.paid).toBeLessThanOrEqual(want.total);
              if (want.readings.at(-1) !== want.paid) want.readings.push(want.paid);
            }
            // Ledger and audit trail only grow (rows go only with a purged order).
            for (const table of ["payments", "order_events"] as const) {
              const now = new Map(after[table].map((r) => [r.id, r]));
              for (const r of before[table]) if (model.has(r.order_id)) expect(now.get(r.id)).toEqual(r);
            }
            // At most one reversal per payment.
            const reversals = after.payments.flatMap((p) => (p.voids_payment_id ? [p.voids_payment_id] : []));
            expect(new Set(reversals).size).toBe(reversals.length);
            // Every accepted mutation is on the timeline. An edit that changed nothing is not.
            const changed = JSON.stringify(after.orders.map((o) => ({ ...o, updated_at: 0, updated_by: 0 }))) !== JSON.stringify(before.orders.map((o) => ({ ...o, updated_at: 0, updated_by: 0 })));
            if (accepted && !quiet && (x.t !== "edit" || changed)) expect(after.order_events.length).toBeGreaterThan(before.order_events.length);
            before = after;
          }
          expect(h.dateParams).toEqual([]);
        }),
      { numRuns: 100 },
    );
  }, 180_000);

  it("rolls every mutation back whole when its audit line can't be written", async () => {
    const { data: a } = await act.createOrder(form({ depositAmount: 20 }));
    const { data: b } = await act.createOrder(form());
    await act.deleteOrder(b!.id);
    const [payment] = await rows<Row>("SELECT * FROM payments");
    await pg.exec("ALTER TABLE order_events ADD CONSTRAINT boom CHECK (false) NOT VALID");
    try {
      const before = await snapshot();
      const mutations: Record<string, () => Promise<unknown>> = {
        create: () => act.createOrder(form({ depositAmount: 5 })),
        status: () => act.updateOrderStatus({ orderId: a!.id, status: "Printing" }),
        edit: () => act.updateOrder(a!.id, form({ totalAmount: 90, depositAmount: 30 }), { paidAtLoad: 20 }),
        pay: () => act.recordDeposit(a!.id, 5),
        settle: () => act.settleAndComplete(a!.id),
        void: () => act.voidPayment(payment.id, "typed twice"),
        assign: () => act.assignOrder(a!.id, STAFF),
        note: () => act.addOrderNote(a!.id, "hi"),
        trash: () => act.deleteOrder(a!.id),
        restore: () => act.restoreOrder(b!.id),
      };
      for (const [name, run] of Object.entries(mutations)) {
        expect(await ok(run()).catch(() => false), name).toBe(false);
        expect(await snapshot(), name).toEqual(before);
      }
    } finally {
      await pg.exec("ALTER TABLE order_events DROP CONSTRAINT boom");
    }
  });

  it("refuses every action on an order in the trash, without a trace", async () => {
    const { data } = await act.createOrder(form({ depositAmount: 20 }));
    const id = data!.id;
    const [payment] = await rows<Row>("SELECT * FROM payments");
    expect(await ok(act.restoreOrder(id)), "restore a live order").toBe(false);
    expect(await ok(act.permanentlyDeleteOrder(id)), "purge a live order").toBe(false);
    await act.deleteOrder(id);
    const before = await snapshot();
    const refused: Record<string, () => Promise<unknown>> = {
      "trash again": () => act.deleteOrder(id), // would restart the 30 days before the purge
      edit: () => act.updateOrder(id, form({ title: "New", depositAmount: 20 })),
      pay: () => act.recordDeposit(id, 5),
      settle: () => act.settleAndComplete(id),
      void: () => act.voidPayment(payment.id, "typed twice"),
      status: () => act.updateOrderStatus({ orderId: id, status: "Printing" }),
      assign: () => act.assignOrder(id, STAFF),
      note: () => act.addOrderNote(id, "hi"),
      "delete its customer": () => deleteCustomer(CUSTOMERS[0]),
    };
    for (const [name, run] of Object.entries(refused)) {
      expect(await ok(run()), name).toBe(false);
      expect(await snapshot(), name).toEqual(before);
    }
  });

  it("stores unit prices in centavos, so saving an untouched form logs no edit", async () => {
    const price = fc.double({ min: 0, max: 99_999, noNaN: true });
    await fc.assert(
      fc.asyncProperty(fc.array(price, { minLength: 1, maxLength: 4 }), async (prices) => {
          await reset();
          const items = prices.map((unitPrice) => ({ productType: "Mug" as const, quantity: 1, unitPrice }));
          const { data } = await act.createOrder(form({ items }));
          const stored = await rows<{ id: string; unit_price: string }>("SELECT id, unit_price FROM order_items");
          expect(stored.map((s) => Number(s.unit_price)).sort()).toEqual(prices.map(roundMoney).sort());
          const left = [...prices];
          const resend = stored.map((s) => {
            const [unitPrice] = left.splice(left.findIndex((p) => roundMoney(p) === Number(s.unit_price)), 1);
            return { ...items[0], id: s.id, unitPrice };
          });
          expect(await ok(act.updateOrder(data!.id, form({ items: resend })))).toBe(true);
          expect((await rows("SELECT type FROM order_events")).map((e) => e.type)).toEqual(["created"]);
        }),
      { numRuns: 60 },
    );
  }, 60_000);

  it("never lowers what an old overpaid order received when it is released", async () => {
    // Rows from before the payment cap can hold more than their total.
    const { data } = await act.createOrder(form({ totalAmount: 100, depositAmount: 100 }));
    await pg.query("UPDATE orders SET total_amount = 80 WHERE id = $1", [data!.id]);
    expect(await act.settleAndComplete(data!.id)).toMatchObject({ success: true });
    const s = await snapshot();
    expect(cents(s.orders[0].deposit_amount)).toBe(s.payments.reduce((n, p) => n + cents(p.amount), 0));
  });
});

// ── Reports over any stored data, overpaid and trashed orders included ──────

describe("balances and reports", () => {
  it("agree with each other and with the ledger, and never let one order hide another's balance", async () => {
    const order = fc.record({ total: money, paid: money, c: fc.nat(1), trashed: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(fc.array(order, { maxLength: 8 }), async (list) => {
          await reset();
          for (const o of list) {
            const [r] = await rows<Row>(
              "INSERT INTO orders (customer_id, title, total_amount, deposit_amount, deleted_at) VALUES ($1, 'x', $2, $3, $4) RETURNING id",
              [CUSTOMERS[o.c], (o.total / 100).toFixed(2), (o.paid / 100).toFixed(2), o.trashed ? new Date() : null],
            );
            await pg.query("INSERT INTO order_items (order_id, product_type, quantity, unit_price) VALUES ($1, 'Mug', 1, $2)", [r.id, (o.total / 100).toFixed(2)]);
            if (o.paid) await pg.query("INSERT INTO payments (order_id, amount) VALUES ($1, $2)", [r.id, (o.paid / 100).toFixed(2)]);
          }
          const live = list.filter((o) => !o.trashed);
          const owed = (of: typeof live) => of.reduce((s, o) => s + Math.max(0, o.total - o.paid), 0);
          const paid = live.reduce((s, o) => s + o.paid, 0);

          expect(cents((await act.getOrderStats()).pendingRevenue)).toBe(owed(live));
          expect((await getReceivables()).reduce((s, r) => s + cents(r.balance), 0)).toBe(owed(live));
          for (const c of await getCustomersWithOrderCount()) {
            expect(cents(c.balance)).toBe(owed(live.filter((o) => CUSTOMERS[o.c] === c.id)));
          }
          expect((await getDailyMoney()).reduce((s, d) => s + cents(d.collected), 0)).toBe(paid);
          const range = await getRangeReport();
          expect([cents(range.collected), cents(range.booked)]).toEqual([paid, live.reduce((s, o) => s + o.total, 0)]);
          expect(range.byMethod.reduce((s, x) => s + cents(x.amount), 0)).toBe(paid);
          expect(cents((await act.getCollections()).total)).toBe(paid);
          const booked = live.reduce((s, o) => s + o.total, 0);
          expect((await getProductTypeBreakdown()).reduce((s, x) => s + cents(x.totalRevenue), 0)).toBe(booked);
          expect((await getTopCustomers()).reduce((s, x) => s + cents(x.totalSpent), 0)).toBe(booked);
          await act.getDayActivity();
          await act.getWorkQueue();
          // postgres.js can't serialize a Date placed in raw SQL; PGlite can, so check the parameters.
          expect(h.dateParams).toEqual([]);
        }),
      { numRuns: 60 },
    );
  }, 60_000);

  it("the daily purge takes exactly the orders trashed more than 30 days ago", async () => {
    for (const days of [null, 0, 1, 29, 29.99, 30.01, 31, 400]) {
      await pg.query("INSERT INTO orders (customer_id, title, deleted_at) VALUES ($1, $2, now() - $3::float8 * interval '1 day')", [CUSTOMERS[0], String(days), days]);
    }
    expect(await purgeExpiredTrash()).toHaveLength(3);
    expect((await rows("SELECT title FROM orders")).map((r) => r.title).sort()).toEqual(["0", "1", "29", "29.99", "null"]);
  });
});

describe("findCustomerByContact", () => {
  it("finds a customer by email in either column and by phone however it is typed", async () => {
    const local = fc.stringMatching(/^[a-z][a-z0-9.]{0,10}[a-z0-9]$/);
    const flip = (s: string, mask: number) => [...s].map((ch, i) => ((mask >> i % 30) & 1 ? ch.toUpperCase() : ch)).join("");
    await fc.assert(
      fc.asyncProperty(local, fc.nat(), fc.boolean(), fc.stringMatching(/^9[0-9]{9}$/), fc.constantFrom("0", "+63", "63", "+63 "), async (name, mask, inEmail, phone, prefix) => {
          await reset();
          const email = `${name}@shop.ph`;
          await pg.query(`UPDATE customers SET ${inEmail ? "email" : "contact_number"} = $1 WHERE id = $2`, [flip(email, mask), CUSTOMERS[0]]);
          await pg.query("UPDATE customers SET contact_number = $1 WHERE id = $2", [`0${phone}`, CUSTOMERS[1]]);
          expect((await findCustomerByContact(db, ` ${flip(email, ~mask)} `))?.id).toBe(CUSTOMERS[0]);
          expect((await findCustomerByContact(db, `${prefix}${phone.slice(0, 3)}-${phone.slice(3, 6)} ${phone.slice(6)}`))?.id).toBe(CUSTOMERS[1]);
        }),
      { numRuns: 100 },
    );
  }, 60_000);
});

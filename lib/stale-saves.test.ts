import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { OrderFormValues } from "@/lib/validators";

// Someone saves, approves or assigns from a screen that is out of date. Each
// case is a sequence a TLA-ts model of these actions found. The real actions
// run on an in-process Postgres; true races are in ledger-race.test.ts.

const ANA = "00000000-0000-4000-8000-00000000000a";
const BEN = "00000000-0000-4000-8000-00000000000b";
const CUSTOMER = "00000000-0000-4000-8000-0000000000c1";

const h = vi.hoisted(() => ({ me: "", erased: [] as string[], bans: [] as string[], role: (async () => "") as (id: string) => Promise<string> }));
vi.mock("@/db", async () => ({ db: await (await import("./test-db")).createTestDb() }));
vi.mock("@/lib/auth", () => {
  const session = async () => {
    const id = h.me; // whoever is calling, read before anything is awaited
    return { user: { id }, profile: { id, role: await h.role(id) } };
  };
  return {
    getSessionProfile: session,
    requireAuth: async () => (await session()).user,
    requireAdmin: async () => {
      const s = await session();
      if (s.profile.role !== "admin") throw new Error("Unauthorized");
      return s;
    },
  };
});
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/site-url", () => ({ siteOrigin: async () => "https://shop.test" }));
vi.mock("@/lib/order-notify", () => ({ customerEmailOf: () => null, sendTrackingEmail: async () => false }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({}) }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ auth: { admin: { updateUserById: async (id: string) => (h.bans.push(id), { error: null }) } } }),
}));
vi.mock("@/lib/cloudinary", () => ({ deleteCloudinaryAsset: async (id: string) => void h.erased.push(id), uploadOrderAsset: async () => null }));

import { db } from "@/db";
import * as act from "@/app/actions/orders";
import * as files from "@/app/actions/files";
import * as staff from "@/app/actions/staff";
import { toOrderFormValues } from "@/lib/order-merge";

const pg = (db as unknown as { $client: PGlite }).$client;
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;
h.role = async (id) => (await rows<{ role: string }>("SELECT role FROM profiles WHERE id = $1", [id]))[0].role;

const as = <T>(who: string, run: () => T) => {
  h.me = who;
  return run();
};
const newOrder = async (over: Partial<OrderFormValues> = {}) => {
  const { data } = await as(ANA, () =>
    act.createOrder({
      customerId: CUSTOMER,
      title: "Job",
      status: "Pending",
      totalAmount: 100,
      depositAmount: 40,
      items: [{ productType: "Mug", quantity: 1, unitPrice: 100 }],
      ...over,
    }),
  );
  return data!.id;
};
/** What the edit form holds when it is opened now. */
const openForm = async (id: string) => toOrderFormValues((await as(ANA, () => act.getOrder(id)))!);
const save = (who: string, id: string, loaded: OrderFormValues, change: Partial<OrderFormValues>) =>
  as(who, () => act.updateOrder(id, { ...loaded, ...change }, { paidAtLoad: loaded.depositAmount, loaded }));
const read = async (id: string) =>
  (
    await rows<{ title: string; status: string; total: number; paid: number; owner: string | null }>(
      "SELECT title, status, total_amount::float AS total, deposit_amount::float AS paid, assigned_to AS owner FROM orders WHERE id = $1",
      [id],
    )
  )[0];
const messages = async (type: string) =>
  (await rows<{ message: string }>("SELECT message FROM order_events WHERE type = $1 ORDER BY created_at", [type])).map((r) => r.message);

/** Holds the next transaction at its start, as if the server were slow just there. */
function holdNextTransaction() {
  let release!: () => void;
  let arrive!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (arrive = r));
  const real = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementationOnce((async (fn: Parameters<typeof real>[0]) => {
    arrive();
    await gate;
    return real(fn);
  }) as typeof db.transaction);
  return { release, reached };
}

beforeEach(async () => {
  vi.restoreAllMocks();
  h.erased.length = h.bans.length = 0;
  await pg.exec(`TRUNCATE customers, orders, payments, order_events, order_items, order_files, profiles CASCADE;
    INSERT INTO profiles (id, full_name, role) VALUES ('${ANA}', 'Ana', 'admin'), ('${BEN}', 'Ben', 'admin');
    INSERT INTO customers (id, name) VALUES ('${CUSTOMER}', 'One');`);
}, 60_000);

describe("saving an edit form that was opened before someone else's change", () => {
  it("keeps a release", async () => {
    const id = await newOrder();
    const form = await openForm(id);
    await as(BEN, () => act.settleAndComplete(id));
    expect((await save(ANA, id, form, { title: "Renamed" })).error).toBeNull();
    expect(await read(id)).toMatchObject({ title: "Renamed", status: "Completed", paid: 100 });
  });

  it("keeps an added item and the new total", async () => {
    const id = await newOrder();
    const form = await openForm(id);
    const shirt = { productType: "T-Shirt" as const, quantity: 1, unitPrice: 200 };
    await save(BEN, id, form, { totalAmount: 300, items: [...form.items, shirt] });
    expect((await save(ANA, id, form, { title: "Renamed" })).error).toBeNull();
    expect(await read(id)).toMatchObject({ title: "Renamed", total: 300 });
    expect((await openForm(id)).items.map((i) => i.productType).sort()).toEqual(["Mug", "T-Shirt"]);
  });

  it("is refused, changing nothing, when both changed the same field", async () => {
    const id = await newOrder();
    const form = await openForm(id);
    await as(BEN, () => act.updateOrderStatus({ orderId: id, status: "Printing" }));
    expect((await save(ANA, id, form, { title: "Renamed", status: "Designing" })).error).toMatch(/status/);
    expect(await read(id)).toMatchObject({ title: "Job", status: "Printing" });
  });

  it("never lowers a payment on a second try", async () => {
    const id = await newOrder();
    const form = await openForm(id);
    await as(BEN, () => act.recordDeposit(id, 30));
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await save(ANA, id, form, { totalAmount: 60 })).error).toMatch(/more than the order total/);
    }
    expect(await read(id)).toMatchObject({ total: 100, paid: 70 });
  });

  it("rejects a loaded copy that isn't an order", async () => {
    const id = await newOrder();
    const form = await openForm(id);
    const res = await as(ANA, () => act.updateOrder(id, form, { loaded: { title: 1 } as never }));
    expect(res.error).toBe("Invalid order data");
  });
});

describe("open jobs never belong to a deactivated account", () => {
  it("after a restore from the trash", async () => {
    const id = await newOrder();
    await as(ANA, () => act.assignOrder(id, BEN));
    await as(ANA, () => act.deleteOrder(id));
    await as(ANA, () => staff.setStaffActive(BEN, false));
    await as(ANA, () => act.restoreOrder(id));
    expect((await read(id)).owner).toBeNull();
    expect(await messages("assigned")).toContain("Unassigned (Ben's account was deactivated)");
  });

  it.each(["the board", "the edit form"])("after a finished job is reopened from %s", async (from) => {
    const id = await newOrder();
    await as(ANA, () => act.assignOrder(id, BEN));
    await as(ANA, () => act.updateOrderStatus({ orderId: id, status: "Completed" }));
    await as(ANA, () => staff.setStaffActive(BEN, false));
    expect((await read(id)).owner).toBe(BEN); // finished work keeps its history
    if (from === "the board") await as(ANA, () => act.updateOrderStatus({ orderId: id, status: "Printing" }));
    else await save(ANA, id, await openForm(id), { status: "Printing" });
    expect(await read(id)).toMatchObject({ status: "Printing", owner: null });
  });

  it("keeps an active owner through restore and reopen", async () => {
    const id = await newOrder();
    await as(ANA, () => act.assignOrder(id, BEN));
    await as(ANA, () => act.updateOrderStatus({ orderId: id, status: "Completed" }));
    await as(ANA, () => act.deleteOrder(id));
    await as(ANA, () => act.restoreOrder(id));
    await as(ANA, () => act.updateOrderStatus({ orderId: id, status: "Printing" }));
    expect((await read(id)).owner).toBe(BEN);
  });

  it("when the account is deactivated while the job is being assigned", async () => {
    const id = await newOrder();
    const hold = holdNextTransaction();
    const assigning = as(ANA, () => act.assignOrder(id, BEN));
    await hold.reached;
    await as(ANA, () => staff.setStaffActive(BEN, false));
    hold.release();
    expect((await assigning).error).toMatch(/deactivated/);
    expect((await read(id)).owner).toBe(ANA);
  });
});

describe("the shop always keeps an admin", () => {
  it.each([
    ["demote", (id: string) => staff.setStaffRole(id, "staff")],
    ["deactivate", (id: string) => staff.setStaffActive(id, false)],
  ])("when two admins %s each other at once", async (_, change) => {
    const results = await Promise.all([as(ANA, () => change(BEN)), as(BEN, () => change(ANA))]);
    expect(results.filter((r) => "error" in r && r.error)).toHaveLength(1);
    expect(await rows("SELECT id FROM profiles WHERE role = 'admin' AND deactivated_at IS NULL")).toHaveLength(1);
    // The refused request must not have banned anyone either.
    expect(h.bans.length).toBeLessThanOrEqual(1);
  });
});

describe("the file timeline only records what happened", () => {
  const addProof = async (orderId: string) =>
    (
      await rows<{ id: string }>(
        "INSERT INTO order_files (order_id, kind, url, public_id, file_name) VALUES ($1, 'proof', 'https://x.test/p.png', 'p', 'p.png') RETURNING id",
        [orderId],
      )
    )[0].id;

  it("no approval for a proof that was just removed", async () => {
    const proof = await addProof(await newOrder());
    const hold = holdNextTransaction();
    const approving = as(ANA, () => files.setProofApproved(proof, true));
    await hold.reached;
    await as(BEN, () => files.removeOrderFile(proof));
    hold.release();
    expect((await approving).error).toBe("File not found");
    expect(await messages("file")).toEqual(["Removed proof “p.png”"]);
  });

  it("one removal when two people remove the same file", async () => {
    const proof = await addProof(await newOrder());
    const results = await Promise.all([as(ANA, () => files.removeOrderFile(proof)), as(BEN, () => files.removeOrderFile(proof))]);
    expect(results.filter((r) => r.error)).toHaveLength(1);
    expect(await messages("file")).toHaveLength(1);
    expect(h.erased).toEqual(["p"]);
  });
});

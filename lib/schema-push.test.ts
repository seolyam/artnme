import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { expect, it } from "vitest";
import * as schema from "../db/schema";

// What `pnpm db:push` would do, on an in-process Postgres.

const plan = async (pg: PGlite) => {
  const { pushSchema } = await import("drizzle-kit/api");
  type Db = Parameters<typeof pushSchema>[1];
  return pushSchema(schema, drizzle(pg) as unknown as Db);
};
const withoutRls = async (pg: PGlite) =>
  (await pg.query("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND NOT relrowsecurity")).rows;
const newOrder = async (pg: PGlite) => {
  const { rows } = await pg.query<{ order_number: number }>(
    "WITH c AS (INSERT INTO customers (name) VALUES ('Ana') RETURNING id) INSERT INTO orders (customer_id, title) SELECT id, 'Job' FROM c RETURNING order_number",
  );
  return rows[0].order_number;
};

it("sets up an empty database with RLS on every table and order numbers from 1000", async () => {
  const pg = new PGlite();
  await (await plan(pg)).apply();
  expect(await withoutRls(pg)).toEqual([]);
  expect(await newOrder(pg)).toBe(1000);
}, 60_000);

const inUse = async () => {
  const pg = new PGlite();
  await (await plan(pg)).apply();
  await newOrder(pg);
  return pg;
};

it("changes nothing that matters when pushed again: RLS stays on and order numbers carry on", async () => {
  const pg = await inUse();
  const again = await plan(pg);
  expect(again.statementsToExecute.filter((q) => /DISABLE|DROP|SEQUENCE/i.test(q))).toEqual([]);
  await again.apply();
  expect(await withoutRls(pg)).toEqual([]);
  expect(await newOrder(pg)).toBe(1001);
}, 60_000);

it("stops before changing anything on a database set up by the scripts, like production", async () => {
  const pg = await inUse();
  // scripts/add-order-number-column.ts ties the sequence to its column, which
  // hides it from drizzle-kit: push tries to create it again and fails. Live
  // schema changes go through scripts/, so failing first is the safe outcome.
  await pg.exec("ALTER SEQUENCE order_number_seq OWNED BY orders.order_number; ALTER TABLE customers DROP COLUMN email");
  const push = await plan(pg);
  expect(push.statementsToExecute.filter((q) => /DISABLE|DROP/i.test(q))).toEqual([]);
  expect(push.statementsToExecute[0]).toContain("CREATE SEQUENCE");
  await expect(push.apply()).rejects.toThrow();
  const { rows } = await pg.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'customers' AND column_name = 'email'");
  expect(rows).toEqual([]); // the pending change was not reached
  expect(await withoutRls(pg)).toEqual([]);
  expect(await newOrder(pg)).toBe(1001);
}, 60_000);

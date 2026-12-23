import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "../db/schema";

/** Test only: an in-process Postgres with the tables of db/schema.ts. */
export async function createTestDb(logQuery: (query: string, params: unknown[]) => void = () => {}) {
  const kit = await import("drizzle-kit/api");
  const pg = new PGlite();
  const ddl = await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema));
  for (const statement of ddl) await pg.exec(statement);
  return drizzle(pg, { schema, logger: { logQuery } });
}

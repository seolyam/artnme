import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import { isConnectionLost } from "@/lib/db-connection-errors";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is not set");
}

// `max_pipeline` is a real postgres.js option that its type definitions omit.
type ClientOptions = postgres.Options<Record<string, never>> & { max_pipeline?: number };

function createClient(url: string) {
  const options: ClientOptions = {
    prepare: false, // required for Supabase transaction pooler
    // The Supabase pooler drops idle sockets without telling the client, and
    // the next query sent down a dead socket hangs until the statement
    // timeout. Close idle connections ourselves well before that happens,
    // recycle long-lived ones, and fail fast when a new one can't be opened.
    idle_timeout: 20,
    max_lifetime: 60 * 10,
    connect_timeout: 10,
    // No pipelining. postgres.js sends the next query down a connection
    // before the previous one's ReadyForQuery arrives; the transaction pooler
    // hands the backend back at that boundary, so the follow-up messages land
    // on a different backend. The first one sits in ClientRead until the
    // statement timeout and the request never finishes. One statement at a
    // time per connection avoids the race entirely.
    max_pipeline: 0,
  };
  const client = postgres(url, options);

  // With max_pipeline: 0, postgres.js never runs the hook sql.begin() uses
  // to pin its connection, and then rejects the BEGIN as UNSAFE_TRANSACTION.
  // Run transactions on an explicitly reserved connection instead; drizzle's
  // db.transaction() calls client.begin(fn) and only needs this much.
  const begin = async (...args: unknown[]) => {
    const fn = args[args.length - 1] as (sql: postgres.ReservedSql) => unknown;
    const reserved = await client.reserve();
    let lost = false;
    try {
      await reserved.unsafe("begin");
      const out = fn(reserved);
      const result = await (Array.isArray(out) ? Promise.all(out) : out);
      await reserved.unsafe("commit");
      return result;
    } catch (error) {
      // If the pooler dropped the socket, postgres.js has already moved this
      // connection to its closed list and the server rolled the transaction
      // back. Writing ROLLBACK to it would throw from a timer (socket is null)
      // and crash the process, and releasing it would put the dead connection
      // back in the open pool.
      lost = isConnectionLost(error);
      if (!lost) {
        await reserved.unsafe("rollback").catch((rollbackError) => {
          lost = isConnectionLost(rollbackError);
        });
      }
      throw error;
    } finally {
      if (!lost) reserved.release();
    }
  };
  client.begin = begin as typeof client.begin;

  return client;
}

// Dev hot reloads re-evaluate this module; reuse one pool instead of leaking
// a new set of pooler connections on every save.
const globalForDb = globalThis as unknown as { pgClient?: ReturnType<typeof postgres> };
const client = globalForDb.pgClient ?? createClient(process.env.DATABASE_URL);
if (process.env.NODE_ENV !== "production") globalForDb.pgClient = client;

export const db = drizzle(client, { schema });

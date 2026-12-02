import postgres from "postgres";

/**
 * Table for staff push alerts (installed app on staff phones). Safe to run
 * repeatedly; the table is created with RLS on and no policies, like the
 * others: only the server's database connection reads it (scripts/check-rls.ts).
 *
 *   pnpm dlx dotenv-cli -e .env.local -- pnpm tsx scripts/add-push-subscriptions.ts
 */

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL not set");
  process.exit(1);
}

const sql = postgres(url, { prepare: false, max: 1, onnotice: () => {} });

async function run() {
  await sql`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      endpoint text NOT NULL UNIQUE,
      p256dh text NOT NULL,
      auth text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  await sql`ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY`;
  await sql`CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions (user_id)`;
  console.log("push_subscriptions ready");
}

run()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());

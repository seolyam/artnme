import postgres from "postgres";

/**
 * Table for the AI usage log (lib/ai/usage.ts, db/schema.ts aiCalls). Safe to
 * run repeatedly; the table is created with RLS on and no policies, like the
 * others: only the server's database connection reads it (scripts/check-rls.ts).
 *
 *   pnpm dlx dotenv-cli -e .env.local -- pnpm tsx scripts/add-ai-calls.ts
 */

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL not set");
  process.exit(1);
}

const sql = postgres(url, { prepare: false, max: 1, onnotice: () => {} });

async function run() {
  await sql`
    CREATE TABLE IF NOT EXISTS ai_calls (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      feature text NOT NULL,
      model text NOT NULL,
      ok boolean NOT NULL,
      error text,
      input_tokens integer NOT NULL DEFAULT 0,
      output_tokens integer NOT NULL DEFAULT 0,
      cost_usd numeric(12, 6) NOT NULL DEFAULT 0,
      ms integer NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  await sql`ALTER TABLE ai_calls ENABLE ROW LEVEL SECURITY`;
  await sql`CREATE INDEX IF NOT EXISTS ai_calls_created_idx ON ai_calls (created_at)`;
  console.log("ai_calls ready");
}

run()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());

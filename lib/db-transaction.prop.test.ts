import { beforeEach, expect, it, vi } from "vitest";

// db/index.ts against a fake postgres.js: every point a transaction can fail
// at, with a query error or a lost connection (exhaustive).

const h = vi.hoisted(() => ({ log: [] as string[], fail: {} as Record<string, Error>, options: null as Record<string, unknown> | null }));
vi.mock("postgres", () => ({
  default: (_url: string, options: Record<string, unknown>) => {
    h.options = options;
    const reserved = {
      unsafe: async (sql: string) => {
        h.log.push(sql);
        if (h.fail[sql]) throw h.fail[sql];
        return [];
      },
      release: () => void h.log.push("release"),
    };
    return Object.assign(() => {}, { reserve: async () => reserved, options: { parsers: {}, serializers: {} } });
  },
}));

type Begin = { $client: { begin: (fn: () => Promise<unknown>) => Promise<unknown> } };
beforeEach(() => {
  h.log.length = 0;
  h.fail = {};
});

it("commits or rolls back exactly once, and never writes to or repools a dead connection", async () => {
  vi.stubEnv("DATABASE_URL", "postgres://test");
  const { db } = (await import("@/db")) as unknown as { db: Begin };
  const bad = () => new Error("Failed query", { cause: Object.assign(new Error("x"), { code: "23505" }) });
  const lost = () => new Error("Failed query", { cause: Object.assign(new Error("x"), { code: "CONNECTION_CLOSED" }) });

  for (const at of ["none", "begin", "work", "commit"])
    for (const kind of ["bad", "lost"])
      for (const rollback of ["ok", "bad", "lost"]) {
        h.log.length = 0;
        h.fail = {};
        const error = kind === "bad" ? bad() : lost();
        if (at === "begin" || at === "commit") h.fail[at] = error;
        if (rollback !== "ok") h.fail.rollback = rollback === "bad" ? bad() : lost();
        const run = db.$client.begin(async () => {
          h.log.push("work");
          if (at === "work") throw error;
          return "result";
        });
        const where = `${at} ${kind}, rollback ${rollback}`;
        if (at === "none") {
          expect(await run, where).toBe("result");
          expect(h.log, where).toEqual(["begin", "work", "commit", "release"]);
          continue;
        }
        await expect(run, where).rejects.toBe(error);
        const dead = kind === "lost";
        expect(h.log.filter((l) => l === "rollback"), where).toHaveLength(dead ? 0 : 1);
        expect(h.log.includes("release"), where).toBe(!dead && rollback !== "lost");
      }
  // Pipelining or prepared statements hang queries on Supabase's transaction pooler.
  expect(h.options).toMatchObject({ max_pipeline: 0, prepare: false });
});

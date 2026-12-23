import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_RANGE_DAYS, eachDay, rangeBounds, resolveRange } from "./report-range";
import { isStudioOpen } from "./site";
import { addShopDays, daysUntil, parseShopDateTime, shopDayRange, shopToday, toShopInputValue } from "./time";

const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");
/** Every calendar day 2024-2040, computed without the code under test. */
const DAYS = Array.from({ length: Math.round((Date.UTC(2041, 0, 1) - Date.UTC(2024, 0, 1)) / DAY_MS) }, (_, i) =>
  new Date(Date.UTC(2024, 0, 1) + i * DAY_MS).toISOString().slice(0, 10),
);
const MINUTES = Array.from({ length: 1440 }, (_, m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`);

// Exhaustive. Manila has had one fixed offset since 1990, so the day and the
// minute are independent: all days at the edges plus all minutes of a day cover
// every datetime-local value a due date can take in 2024-2040.
describe("shop time, every day 2024-2040 and every minute of a day", { timeout: 60_000 }, () => {
  it("due dates survive the edit form unchanged (was: shifted 8 h per edit)", () => {
    for (const day of DAYS)
      for (const t of ["00:00", "23:59"]) {
        const v = `${day}T${t}`;
        if (toShopInputValue(parseShopDateTime(v)) !== v) expect.fail(v);
      }
    for (const t of MINUTES) expect(toShopInputValue(parseShopDateTime(`2026-12-22T${t}`))).toBe(`2026-12-22T${t}`);
  });

  it("days tile the calendar: no gap, no overlap, 'today' flips at Manila midnight (was: UTC midnight)", () => {
    DAYS.forEach((day, i) => {
      const { start, end } = shopDayRange(day);
      const next = DAYS[i + 1] ?? "2041-01-01";
      const ok =
        end.getTime() === shopDayRange(next).start.getTime() &&
        shopToday(start) === day &&
        shopToday(new Date(end.getTime() - 1)) === day &&
        shopToday(end) === next &&
        addShopDays(day, 1) === next &&
        addShopDays(next, -1) === day;
      if (!ok) expect.fail(day);
    });
  });

  it("'due today' depends only on the shop day, for every minute of now and due", () => {
    const at = (day: string, t: string) => parseShopDateTime(`${day}T${t}`)!;
    for (const t of MINUTES)
      for (const [day, d] of [["2026-12-21", -1], ["2026-12-22", 0], ["2026-12-23", 1]] as const) {
        if (daysUntil(at(day, t), at("2026-12-22", "00:00")) !== d) expect.fail(`${day} ${t} seen at 00:00`);
        if (daysUntil(at(day, "00:00"), at("2026-12-22", t)) !== d) expect.fail(`${day} seen at ${t}`);
      }
  });

  it("the open sign matches Mon-Sat 9-18 for every minute of a week", () => {
    for (let m = 0; m < 7 * 1440; m++) {
      const now = new Date(Date.UTC(2026, 11, 20) + m * 60_000); // a Sunday, read as shop time below
      const open = now.getUTCDay() !== 0 && now.getUTCHours() >= 9 && now.getUTCHours() < 18;
      if (isStudioOpen(new Date(now.getTime() - 8 * 3_600_000)) !== open) expect.fail(now.toISOString());
    }
  });
});

describe("report range from any query string", { timeout: 60_000 }, () => {
  const part = fc.oneof(
    fc.constantFrom(undefined, null, "", "nope", "2026-02-30", "2026-02-31", "0001-01-01", "0999-05-05", "1000-01-01", "9999-12-31"),
    fc.constantFrom(...DAYS),
    fc.tuple(fc.integer({ min: 0, max: 9999 }), fc.integer({ min: 0, max: 13 }), fc.integer({ min: 0, max: 32 }))
      .map(([y, m, d]) => `${String(y).padStart(4, "0")}-${pad(m)}-${pad(d)}`),
    fc.string(),
  );

  it("is always real days, in order, not in the future, at most a year, and lists as many days as it counts", async () => {
    await fc.assert(
      fc.property(part, part, fc.constantFrom(...DAYS), (from, to, today) => {
        const r = resolveRange(from, to, today);
        expect(r.from <= r.to && r.to <= today).toBe(true);
        expect(r.days).toBeGreaterThanOrEqual(1);
        expect(r.days).toBeLessThanOrEqual(MAX_RANGE_DAYS);
        expect(eachDay(r.from, r.to)).toHaveLength(r.days);
        const { start, end } = rangeBounds(r.from, r.to);
        expect(end.getTime() - start.getTime()).toBe(r.days * DAY_MS);
      }),
      { numRuns: 300 },
    );
  });
});

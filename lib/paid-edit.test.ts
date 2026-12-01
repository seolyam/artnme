import { describe, expect, it } from "vitest";
import { resolvePaidEdit } from "./paid-edit";

describe("resolvePaidEdit", () => {
  it("keeps the stored amount when the form didn't change it, even if a payment came in meanwhile", () => {
    // Opened at ₱500 paid; someone recorded ₱300 more; this save only edits items.
    expect(resolvePaidEdit({ submitted: 500, paidAtLoad: 500, stored: 800, isAdmin: false })).toEqual({
      ok: true,
      paid: 800,
      adjustment: 0,
    });
  });

  it("lets an admin correct the amount paid, logged as an adjustment", () => {
    expect(resolvePaidEdit({ submitted: 450, paidAtLoad: 500, stored: 500, isAdmin: true })).toEqual({
      ok: true,
      paid: 450,
      adjustment: -50,
    });
  });

  it("refuses a correction from regular staff (voiding money is admin-only)", () => {
    const r = resolvePaidEdit({ submitted: 0, paidAtLoad: 500, stored: 500, isAdmin: false });
    expect(r.ok).toBe(false);
  });

  it("refuses a correction when a payment was recorded after the form was opened", () => {
    const r = resolvePaidEdit({ submitted: 450, paidAtLoad: 500, stored: 800, isAdmin: true });
    expect(r).toMatchObject({ ok: false, stale: true });
  });

  it("ignores sub-centavo noise from the form", () => {
    expect(resolvePaidEdit({ submitted: 500.004, paidAtLoad: 500, stored: 500, isAdmin: false })).toEqual({
      ok: true,
      paid: 500,
      adjustment: 0,
    });
  });
});

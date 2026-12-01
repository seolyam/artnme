import { describe, expect, it } from "vitest";
import { staffAccess } from "./staff-access";

describe("staffAccess", () => {
  it("lets in a staff member with an active profile", () => {
    expect(staffAccess({ deactivatedAt: null })).toBe("ok");
  });

  it("turns away a deactivated staff member", () => {
    expect(staffAccess({ deactivatedAt: new Date("2026-11-01") })).toBe("deactivated");
  });

  it("turns away a signed-in account the shop never added (no profile)", () => {
    // Supabase lets anyone sign up with the public key; only accounts an admin
    // invited have a profile row.
    expect(staffAccess(undefined)).toBe("not_staff");
    expect(staffAccess(null)).toBe("not_staff");
  });
});

/** Why a signed-in Supabase account may or may not use the staff portal. */
export type StaffAccess = "ok" | "deactivated" | "not_staff";

/**
 * Only accounts an admin invited have a profile row. Supabase Auth accepts
 * sign-ups from anyone holding the public anon key (it ships to every
 * browser), so a session alone proves nothing: no profile, no access.
 */
export function staffAccess(profile: { deactivatedAt: Date | null } | null | undefined): StaffAccess {
  if (!profile) return "not_staff";
  if (profile.deactivatedAt) return "deactivated";
  return "ok";
}

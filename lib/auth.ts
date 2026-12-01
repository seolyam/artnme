import "server-only";

import { cache } from "react";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { createClient } from "@/lib/supabase/server";
import { db } from "@/db";
import { profiles } from "@/db/schema";
import { staffAccess } from "@/lib/staff-access";

/**
 * Plain server helpers — deliberately not "use server", which would publish
 * every export as a client-callable endpoint.
 *
 * Both lookups are wrapped in React cache(), so the layout, getMe() and the
 * page's actions share one Supabase getUser() and one profile query per
 * request instead of repeating them.
 */
const getSessionUser = cache(async () => {
  const supabase = await createClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();
  return error ? null : user;
});

const getProfile = cache(async (userId: string) => {
  return db.query.profiles.findFirst({ where: eq(profiles.id, userId) });
});

export async function requireAuth() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  // Fail closed: an account with no profile was never added by an admin
  // (anyone can sign up to Supabase Auth with the public key). Deactivated
  // staff are also banned in Supabase Auth, but an access token stays valid
  // until it expires; this closes that window. The route signs them out
  // properly (a page can't clear cookies).
  const profile = await getProfile(user.id);
  if (staffAccess(profile) !== "ok") redirect("/auth/signout");
  return user;
}

/** For API routes, which answer 401 instead of redirecting: the signed-in,
 *  active staff user, or null. */
export async function getActiveUser() {
  const user = await getSessionUser();
  if (!user) return null;
  const profile = await getProfile(user.id);
  return staffAccess(profile) === "ok" ? user : null;
}

export async function getSessionProfile() {
  const user = await requireAuth();
  const profile = await getProfile(user.id);
  return { user, profile };
}

export async function requireAdmin() {
  const { user, profile } = await getSessionProfile();
  if (profile?.role !== "admin") {
    throw new Error("Unauthorized: Admin access required");
  }
  return { user, profile };
}

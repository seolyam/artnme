import { roundMoney } from "@/lib/money";

export type PaidEdit =
  | { ok: true; paid: number; adjustment: number }
  | { ok: false; stale?: boolean; message: string };

/**
 * The amount paid to save when an order is edited. The edit form carries the
 * paid figure it was opened with, so:
 * - unchanged in the form → keep what's stored now (a payment recorded while
 *   the form was open must not be overwritten);
 * - changed → a correction: admin-only (like voiding a payment), and only if
 *   nothing was recorded since, saved as a ledger adjustment.
 */
export function resolvePaidEdit({
  submitted,
  paidAtLoad,
  stored,
  isAdmin,
}: {
  submitted: number;
  paidAtLoad: number;
  stored: number;
  isAdmin: boolean;
}): PaidEdit {
  const want = roundMoney(submitted);
  const loaded = roundMoney(paidAtLoad);
  const now = roundMoney(stored);
  if (Math.abs(want - loaded) < 0.01) return { ok: true, paid: now, adjustment: 0 };
  if (!isAdmin) {
    return { ok: false, message: "Only an admin can correct the amount paid. Use “Record payment” for new money." };
  }
  if (Math.abs(now - loaded) >= 0.01) {
    return { ok: false, stale: true, message: "A payment was recorded after you opened this order. Reload and try again." };
  }
  return { ok: true, paid: want, adjustment: roundMoney(want - now) };
}

import { roundMoney, toNumber } from "@/lib/money";
import { toShopInputValue } from "@/lib/time";
import type { OrderFormValues } from "@/lib/validators";

type OrderRow = {
  customerId: string;
  title: string;
  status: string;
  totalAmount: string;
  depositAmount: string;
  dueDate: Date | null;
  items: {
    id: string;
    productType: string;
    description: string | null;
    quantity: number;
    dimensions: string | null;
    unitPrice: string;
  }[];
};

/** A stored order as the edit form holds it. */
export function toOrderFormValues(order: OrderRow): OrderFormValues {
  return {
    customerId: order.customerId,
    title: order.title,
    status: order.status as OrderFormValues["status"],
    totalAmount: toNumber(order.totalAmount),
    depositAmount: toNumber(order.depositAmount),
    // toISOString() would show UTC and shift the due date 8h on every save.
    dueDate: toShopInputValue(order.dueDate),
    items: order.items.map((item) => ({
      id: item.id,
      productType: item.productType as OrderFormValues["items"][number]["productType"],
      description: item.description || "",
      quantity: item.quantity,
      dimensions: item.dimensions || "",
      unitPrice: toNumber(item.unitPrice),
    })),
  };
}

/** Comparable form of the items; sorted, as the database returns them in any order. */
const itemsKey = (items: OrderFormValues["items"]) =>
  items
    .map((it) =>
      JSON.stringify([it.id ?? "", it.productType, it.description ?? "", it.quantity, it.dimensions ?? "", roundMoney(it.unitPrice)]),
    )
    .sort()
    .join("\n");

/** What is compared, and kept or saved, as one unit. */
const PARTS: { label: string; fields: (keyof OrderFormValues)[]; key: (v: OrderFormValues) => string }[] = [
  { label: "customer", fields: ["customerId"], key: (v) => v.customerId },
  { label: "order name", fields: ["title"], key: (v) => v.title.trim() },
  { label: "status", fields: ["status"], key: (v) => v.status },
  { label: "due date", fields: ["dueDate"], key: (v) => v.dueDate ?? "" },
  // Together: a total is only right for the items it was worked out from.
  { label: "items or total", fields: ["items", "totalAmount"], key: (v) => `${roundMoney(v.totalAmount)}\n${itemsKey(v.items)}` },
];

/**
 * Three-way merge for an edit form that may be out of date. The row lock makes
 * saves take turns, but can't tell that a form was filled in before someone
 * else's change, so the form also sends the values it was opened with:
 * - not touched in the form → keep what's stored now;
 * - touched, and stored is still what the form was opened with → save it;
 * - touched by both, differently → refuse, so nobody's work is lost silently.
 * The amount paid has its own rules (resolvePaidEdit).
 */
export function mergeOrderEdit({
  loaded,
  submitted,
  stored,
}: {
  loaded: OrderFormValues;
  submitted: OrderFormValues;
  stored: OrderFormValues;
}): { ok: true; values: OrderFormValues } | { ok: false; message: string } {
  const values = { ...submitted };
  const conflicts: string[] = [];
  for (const { label, fields, key } of PARTS) {
    const [was, mine, now] = [key(loaded), key(submitted), key(stored)];
    if (mine === was) Object.assign(values, Object.fromEntries(fields.map((f) => [f, stored[f]])));
    else if (now !== was && now !== mine) conflicts.push(label);
  }
  if (conflicts.length > 0) {
    return {
      ok: false,
      message: `Someone else changed the ${conflicts.join(" and ")} after you opened this order. Reload and try again.`,
    };
  }
  return { ok: true, values };
}

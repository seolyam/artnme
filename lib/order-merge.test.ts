import { describe, expect, it } from "vitest";
import { mergeOrderEdit, toOrderFormValues } from "./order-merge";

const MUG = { id: "00000000-0000-4000-8000-000000000001", productType: "Mug", description: null, quantity: 1, dimensions: null, unitPrice: "100.00" };
const SHIRT = { id: "00000000-0000-4000-8000-000000000002", productType: "T-Shirt", description: "Red", quantity: 2, dimensions: null, unitPrice: "50.00" };
const row = {
  customerId: "00000000-0000-4000-8000-0000000000c1",
  title: "Job",
  status: "Pending",
  totalAmount: "100.00",
  depositAmount: "40.00",
  dueDate: new Date("2026-12-24T09:00:30Z"),
  items: [MUG],
};
const loaded = toOrderFormValues(row);

describe("mergeOrderEdit", () => {
  it("keeps what someone else changed when this form didn't touch it", () => {
    const stored = toOrderFormValues({ ...row, status: "Completed", dueDate: null, totalAmount: "200.00", items: [SHIRT, MUG] });
    const r = mergeOrderEdit({ loaded, submitted: { ...loaded, title: "Renamed" }, stored });
    expect(r).toEqual({ ok: true, values: { ...stored, title: "Renamed", depositAmount: loaded.depositAmount } });
  });

  it("saves every field this form changed when nobody else did", () => {
    const submitted = { ...loaded, title: "Renamed", status: "Printing" as const, totalAmount: 90, dueDate: "", items: [{ productType: "Mug" as const, quantity: 3, unitPrice: 30 }] };
    expect(mergeOrderEdit({ loaded, submitted, stored: loaded })).toEqual({ ok: true, values: submitted });
  });

  it("refuses when both changed the same thing differently, and says what", () => {
    const stored = { ...loaded, status: "Completed" as const, title: "Theirs" };
    const r = mergeOrderEdit({ loaded, submitted: { ...loaded, status: "Printing", title: "Mine" }, stored });
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/order name and status/) });
  });

  it("accepts both making the same change", () => {
    const both = { ...loaded, status: "Printing" as const };
    expect(mergeOrderEdit({ loaded, submitted: both, stored: both })).toMatchObject({ ok: true });
  });

  it("treats items and total as one: a total typed against old items is refused", () => {
    const stored = toOrderFormValues({ ...row, items: [MUG, SHIRT] });
    expect(mergeOrderEdit({ loaded, submitted: { ...loaded, totalAmount: 90 }, stored }).ok).toBe(false);
  });

  it("ignores item order, which the database doesn't promise", () => {
    const two = toOrderFormValues({ ...row, items: [MUG, SHIRT] });
    const stored = toOrderFormValues({ ...row, items: [SHIRT, MUG] });
    expect(mergeOrderEdit({ loaded: two, submitted: { ...two, totalAmount: 90 }, stored }).ok).toBe(true);
  });
});

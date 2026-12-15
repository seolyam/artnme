import { describe, expect, it } from "vitest";
import { SIZE_CHART, SIZE_CHART_IS_SAMPLE, cutForSize } from "./sizes";

describe("size chart", () => {
  it("grows in both width and length from the smallest size to the largest", () => {
    for (let i = 1; i < SIZE_CHART.length; i++) {
      expect(SIZE_CHART[i].widthCm).toBeGreaterThan(SIZE_CHART[i - 1].widthCm);
      expect(SIZE_CHART[i].lengthCm).toBeGreaterThan(SIZE_CHART[i - 1].lengthCm);
    }
  });

  it("is flagged as sample numbers until the shop measures its own blanks", () => {
    expect(SIZE_CHART_IS_SAMPLE).toBe(true);
  });

  it("turns a size into a sewing pattern in metres: half the flat width, the full length", () => {
    const l = SIZE_CHART.find((s) => s.label === "L")!;
    const cut = cutForSize("L");
    expect(cut.half).toBeCloseTo(l.widthCm / 200);
    expect(cut.length).toBeCloseTo(l.lengthCm / 100);
    expect(cut.sleeve).toBeGreaterThan(cut.half);
  });
});
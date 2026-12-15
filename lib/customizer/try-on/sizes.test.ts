import { describe, expect, it } from "vitest";
import { BASE_BODY, SIZE_CHART, SIZE_CHART_IS_SAMPLE, bodyScale, cutForSize } from "./sizes";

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

describe("bodyScale", () => {
  it("leaves the mannequin as it is for the person it was modelled on", () => {
    const s = bodyScale(BASE_BODY.heightCm, BASE_BODY.weightKg);
    expect(s.height).toBeCloseTo(1);
    expect(s.width).toBeCloseTo(1);
  });

  it("makes a taller person of the same weight taller and slimmer", () => {
    const s = bodyScale(BASE_BODY.heightCm + 15, BASE_BODY.weightKg);
    expect(s.height).toBeGreaterThan(1);
    expect(s.width).toBeLessThan(1);
  });

  it("makes a heavier person wider, within limits the mannequin can take", () => {
    expect(bodyScale(BASE_BODY.heightCm, BASE_BODY.weightKg + 20).width).toBeGreaterThan(1);
    const extreme = bodyScale(140, 200);
    expect(extreme.width).toBeLessThanOrEqual(1.5);
    expect(bodyScale(200, 30).width).toBeGreaterThanOrEqual(0.8);
  });
});

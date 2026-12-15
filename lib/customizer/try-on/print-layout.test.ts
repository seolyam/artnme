import { describe, expect, it } from "vitest";
import { STUDIO_SHOULDER_Y, neckCutouts, printRect, textureSize } from "./print-layout";
import { buildShirtPattern } from "./shirt-pattern";
import { cutForSize } from "./sizes";

const pattern = buildShirtPattern({ cut: cutForSize("M"), spacing: 0.0215, arm: { y: 1.42, z: 0 }, chest: { x: 0.165, z: 0.12 } });
const size = textureSize(pattern, 2048);
const base = { position: [0, 1.36, 0.14] as [number, number, number], rotation: [0, 0, 0] as [number, number, number], scale: [0.28, 0.28, 0.28] as [number, number, number], flipped: false };

describe("printRect", () => {
  it("puts a centred front print in the middle of the front half, as far below the shoulder as in the studio", () => {
    const r = printRect({ ...base, placement: "front" }, pattern, size);
    expect(r.cx).toBeCloseTo(size.width / 4, 0);
    const metresPerPx = (2 * pattern.sleeve) / (size.width / 2);
    expect(r.cy * metresPerPx).toBeCloseTo(STUDIO_SHOULDER_Y - 1.36, 2);
    expect(r.mirror).toBe(false);
  });

  it("keeps the print's real size whatever the shirt size", () => {
    const r = printRect({ ...base, placement: "front" }, pattern, size);
    const metresPerPx = (2 * pattern.sleeve) / (size.width / 2);
    expect(r.w * metresPerPx).toBeCloseTo(0.28, 3);
  });

  it("draws a back print in the back half as seen from behind", () => {
    const right = printRect({ ...base, placement: "back", position: [0.1, 1.36, -0.14] }, pattern, size);
    expect(right.cx).toBeGreaterThan(size.width / 2);
    // World +x is on the viewer's left when they stand behind the shirt.
    expect(right.cx).toBeLessThan((3 * size.width) / 4);
  });

  it("mirrors flipped artwork", () => {
    expect(printRect({ ...base, placement: "front", flipped: true }, pattern, size).mirror).toBe(true);
  });
});

describe("neckCutouts", () => {
  it("cuts each panel's neckline out of the texture as an ellipse at real size, on the shoulder line", () => {
    const cut = cutForSize("M");
    const pxPerM = size.width / 2 / (2 * pattern.sleeve);
    const [front, back] = neckCutouts(pattern, size);
    expect(front.cx).toBeCloseTo(size.width / 4);
    expect(back.cx).toBeCloseTo((3 * size.width) / 4);
    expect(front.cy).toBe(0);
    expect(back.cy).toBe(0);
    expect(front.rx).toBeCloseTo(cut.neck * pxPerM);
    expect(front.ry).toBeCloseTo(cut.frontNeck * pxPerM);
    expect(back.ry).toBeCloseTo(cut.backNeck * pxPerM);
  });
});

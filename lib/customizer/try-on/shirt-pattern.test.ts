import { describe, expect, it } from "vitest";
import { buildShirtPattern } from "./shirt-pattern";
import { cutForSize } from "./sizes";

const ARM = { y: 1.42, z: 0 };
const CHEST = { x: 0.165, z: 0.12 };
const make = (size = "M", chest = CHEST) => buildShirtPattern({ cut: cutForSize(size), spacing: 0.0215, arm: ARM, chest });

describe("buildShirtPattern", () => {
  it("makes a valid indexed mesh with UVs inside the texture", () => {
    const p = make();
    const count = p.rest.length / 3;
    expect(p.uv.length / 2).toBe(count);
    expect(p.worn.length).toBe(p.rest.length);
    for (const i of p.index) expect(i).toBeLessThan(count);
    for (const t of p.uv) {
      expect(t).toBeGreaterThanOrEqual(0);
      expect(t).toBeLessThanOrEqual(1);
    }
  });

  it("maps the front panel to the left half of the print texture and the back to the right", () => {
    const p = make();
    for (let v = 0; v < p.panel.length; v++) {
      if (p.panel[v] === 0) expect(p.uv[2 * v]).toBeLessThanOrEqual(0.5);
      else expect(p.uv[2 * v]).toBeGreaterThanOrEqual(0.5);
    }
  });

  it("sews the panels: every seam point exists once per panel at the same place, so the solver welds them", () => {
    const cut = cutForSize("M");
    const p = make();
    const seen = new Map<string, number>();
    for (let v = 0; v < p.rest.length / 3; v++) {
      if (p.rest[3 * v + 2] !== 0) continue;
      const key = p.rest[3 * v].toFixed(5) + "," + p.rest[3 * v + 1].toFixed(5);
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    expect(seen.size).toBeGreaterThan(20);
    for (const [key, n] of seen) {
      if (n === 2) continue;
      // Only the back panel reaches the shoulder line inside the front's deeper neckline.
      const [x, y] = key.split(",").map(Number);
      expect(n).toBe(1);
      expect(Math.abs(x)).toBeLessThan(cut.neck);
      expect(y).toBeGreaterThan(p.top - cut.frontNeck);
    }
  });

  it("keeps the unsewn parts of the panels apart so they are not welded shut", () => {
    const p = make();
    const off = Array.from({ length: p.rest.length / 3 }, (_, v) => p.rest[3 * v + 2]).filter((z) => z !== 0);
    expect(off.length).toBeGreaterThan(0);
    for (const z of off) expect(Math.abs(z)).toBeGreaterThan(1e-4);
  });

  it("hangs the shirt from the shoulder seams next to the neck", () => {
    const p = make();
    expect(p.hung.length).toBeGreaterThan(0);
    for (const v of p.hung) expect(p.rest[3 * v + 1]).toBeCloseTo(p.top, 5);
  });

  it("starts the body of the shirt clear of the chest it is given, for any body", () => {
    for (const chest of [CHEST, { x: 0.2, z: 0.16 }, { x: 0.13, z: 0.09 }]) {
      const p = make("S", chest);
      let checked = 0;
      for (let v = 0; v < p.worn.length / 3; v++) {
        const [x, y, z] = [p.worn[3 * v], p.worn[3 * v + 1], p.worn[3 * v + 2]];
        if (y > ARM.y - 0.2 || y < ARM.y - 0.35) continue; // the chest, below the sleeves
        expect((x / chest.x) ** 2 + (z / chest.z) ** 2).toBeGreaterThanOrEqual(1);
        checked++;
      }
      expect(checked).toBeGreaterThan(20);
    }
  });

  it("cuts a larger size wider and longer", () => {
    const extent = (size: string) => {
      const p = make(size);
      let w = 0, lo = Infinity;
      for (let v = 0; v < p.rest.length / 3; v++) {
        w = Math.max(w, Math.abs(p.rest[3 * v]));
        lo = Math.min(lo, p.rest[3 * v + 1]);
      }
      return { w, len: p.top - lo };
    };
    expect(extent("XL").w).toBeGreaterThan(extent("S").w);
    expect(extent("XL").len).toBeGreaterThan(extent("S").len);
  });
});

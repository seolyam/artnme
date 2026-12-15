import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { blendPoint, blendPositions, fitBody, measure, parseBodyModel, shapeWeights, torsoSection } from "./body-model";

/** Writes a body file the way scripts/try-on/bake_anny_body.py does. */
function encode(shapes: number[][][], extra: Partial<Record<string, unknown>> = {}) {
  const flat = shapes.flat(2);
  const lo = [0, 1, 2].map((c) => Math.min(...flat.filter((_, i) => i % 3 === c)));
  const hi = [0, 1, 2].map((c) => Math.max(...flat.filter((_, i) => i % 3 === c)));
  const scale = hi.map((h, c) => (h - lo[c]) / 65535 || 1);
  const positions = Uint16Array.from(flat, (v, i) => Math.round((v - lo[i % 3]) / scale[i % 3]));
  const index = Uint16Array.from([0, 1, 2]);
  const upper = Uint8Array.from(shapes[0].map((_, i) => (i === 0 ? 1 : 0)));
  const pad = (n: number) => n + (-n % 4 + 4) % 4;
  const arrays = {
    positions: { offset: 0, length: positions.length, type: "u16" },
    index: { offset: pad(positions.byteLength), length: index.length, type: "u16" },
    upper: { offset: pad(positions.byteLength) + pad(index.byteLength), length: upper.length, type: "u8" },
  };
  const header = {
    vertexCount: shapes[0].length,
    heights: [0, 1],
    weights: [-1, 0.5, 4],
    quantization: { min: lo, scale },
    arm: shapes.map((s) => s[0]),
    neck: shapes.map((s) => s[1]),
    table: {
      heights: [0, 1],
      weights: [-1, 0.5, 4],
      heightM: [1.5, 1.5, 1.5, 2, 2, 2],
      massKg: [40, 55, 100, 70, 90, 160],
    },
    arrays,
    ...extra,
  };
  let json = new TextEncoder().encode(JSON.stringify(header));
  json = Uint8Array.from([...json, ...new Array(pad(json.length) - json.length).fill(32)]);
  const body = arrays.upper.offset + pad(upper.byteLength);
  const out = new Uint8Array(12 + json.length + body);
  out.set(new TextEncoder().encode("ABDY"), 0);
  new DataView(out.buffer).setUint32(4, 1, true);
  new DataView(out.buffer).setUint32(8, json.length, true);
  out.set(json, 12);
  const base = 12 + json.length;
  out.set(new Uint8Array(positions.buffer), base + arrays.positions.offset);
  out.set(new Uint8Array(index.buffer), base + arrays.index.offset);
  out.set(upper, base + arrays.upper.offset);
  return out.buffer;
}

// Six shapes of three vertices: x says which weight anchor, y which height anchor.
const SHAPES = [0, 1].flatMap((h) =>
  [0, 1, 2].map((w) => [
    [w, h, 0],
    [w, h + 1, 0],
    [w + 1, h, 1],
  ]),
);
const tiny = parseBodyModel(encode(SHAPES));

describe("parseBodyModel", () => {
  it("reads the shapes back within the quantization step", () => {
    expect(tiny.vertexCount).toBe(3);
    expect(tiny.shapes).toHaveLength(6);
    expect(tiny.shapes[4][0]).toBeCloseTo(1, 3);
    expect(tiny.shapes[4][1]).toBeCloseTo(1, 3);
    expect(Array.from(tiny.index)).toEqual([0, 1, 2]);
    expect(Array.from(tiny.upper)).toEqual([1, 0, 0]);
  });

  it("rejects a file that is not a body model", () => {
    expect(() => parseBodyModel(new ArrayBuffer(16))).toThrow();
  });
});

describe("shapeWeights", () => {
  it("is exactly one shape at an anchor and always sums to one", () => {
    expect(Array.from(shapeWeights(tiny, { uh: 1, uw: 0.5 }))).toEqual([0, 0, 0, 0, 1, 0]);
    for (const p of [{ uh: 0.3, uw: -0.2 }, { uh: 0.9, uw: 3 }, { uh: 0, uw: 4 }]) {
      expect(shapeWeights(tiny, p).reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    }
  });

  it("is piecewise linear in weight, with the kink at the middle anchor", () => {
    // Halfway between -1 and 0.5 mixes the first two weight shapes only.
    const w = shapeWeights(tiny, { uh: 0, uw: -0.25 });
    expect(w[0]).toBeCloseTo(0.5);
    expect(w[1]).toBeCloseTo(0.5);
    expect(w[2]).toBe(0);
  });
});

describe("blending", () => {
  it("blends positions and landmarks bilinearly", () => {
    const p = { uh: 0.5, uw: 0.5 + 3.5 / 2 };
    const out = blendPositions(tiny, p);
    expect(out[0]).toBeCloseTo(1.5, 3); // halfway between weight shapes 1 and 2
    expect(out[1]).toBeCloseTo(0.5, 3); // halfway between the heights
    expect(blendPoint(tiny, tiny.arm, p)).toEqual(Array.from(out.slice(0, 3)).map((v) => expect.closeTo(v, 3)));
  });
});

describe("fitBody", () => {
  it("finds the parameters whose height and mass are the person's", () => {
    const p = fitBody(tiny, 175, 72);
    const m = measure(tiny, p);
    expect(m.heightM).toBeCloseTo(1.75, 2);
    expect(m.massKg).toBeCloseTo(72, 0);
  });

  it("stays inside the baked range for people beyond it", () => {
    const p = fitBody(tiny, 250, 500);
    expect(p.uh).toBe(1);
    expect(p.uw).toBe(4);
  });
});

describe("torsoSection", () => {
  it("measures half the width and depth of the body at a height, and its centre", () => {
    // A box torso 0.4 wide, 0.2 deep, centred at z = -0.05, around y = 1.
    const pts: number[] = [];
    for (const x of [-0.2, 0.2]) for (const z of [-0.15, 0.05]) for (const y of [0.9, 1, 1.1]) pts.push(x, y, z);
    const s = torsoSection(Float32Array.from(pts), 1, 0.02);
    expect(s.halfX).toBeCloseTo(0.2);
    expect(s.halfZ).toBeCloseTo(0.1);
    expect(s.centerZ).toBeCloseTo(-0.05);
  });
});

describe("the baked Anny bodies", () => {
  const load = (name: string) => {
    const b = readFileSync(join(process.cwd(), "public/try-on", name));
    return parseBodyModel(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  };

  it.each(["body-male.bin", "body-female.bin"])("%s fits typical customers and stands on the floor", (name) => {
    const model = load(name);
    for (const [cm, kg] of [[150, 45], [165, 60], [175, 80], [185, 100]]) {
      const p = fitBody(model, cm, kg);
      const m = measure(model, p);
      expect(m.heightM).toBeCloseTo(cm / 100, 2);
      expect(Math.abs(m.massKg - kg)).toBeLessThan(2);
      const pos = blendPositions(model, p);
      let lo = Infinity, hi = -Infinity;
      for (let i = 1; i < pos.length; i += 3) {
        lo = Math.min(lo, pos[i]);
        hi = Math.max(hi, pos[i]);
      }
      expect(lo).toBeCloseTo(0, 2);
      expect(hi).toBeGreaterThan(0.95 * (cm / 100));
      expect(hi).toBeLessThan(1.03 * (cm / 100));
      const arm = blendPoint(model, model.arm, p);
      expect(arm[1] / (cm / 100)).toBeGreaterThan(0.75);
      expect(arm[1] / (cm / 100)).toBeLessThan(0.86);
    }
  });
});

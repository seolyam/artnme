// The fitting room's mannequins: male and female Anny bodies (NAVER LABS,
// Apache-2.0; mesh CC0 via MakeHuman/MPFB2) baked by
// scripts/try-on/bake_anny_body.py into public/try-on/body-*.bin. Each file has
// T-posed shapes at a few height and weight parameters, plus tables of the real
// height and mass across those parameters. Blending the shapes gives a body for
// any height and weight in between. Plain maths, no three.js, so it is tested
// against the real files.

export interface BodyParams {
  /** Anny's height parameter. */
  uh: number;
  /** Anny's weight parameter (extrapolated past 0..1 at bake time). */
  uw: number;
}

type ArraySpec = { offset: number; length: number; type: "u16" | "u8" };

interface Header {
  vertexCount: number;
  heights: number[];
  weights: number[];
  quantization: { min: number[]; scale: number[] };
  arm: number[][];
  neck: number[][];
  table: { heights: number[]; weights: number[]; heightM: number[]; massKg: number[] };
  arrays: { positions: ArraySpec; index: ArraySpec; upper: ArraySpec };
}

export interface BodyModel {
  vertexCount: number;
  /** Triangles, shared by every shape. */
  index: Uint16Array;
  /** 1 for vertices of the upper trunk and shoulders: where the shirt hangs. */
  upper: Uint8Array;
  /** One shape per (height, weight) anchor, height-major, metres, y up, facing +z, feet at y = 0. */
  shapes: Float32Array[];
  heights: number[];
  weights: number[];
  /** Per shape: the left shoulder joint (upper arm's head) and the base of the neck. */
  arm: number[][];
  neck: number[][];
  table: Header["table"];
}

const MAGIC = "ABDY";

export function parseBodyModel(buffer: ArrayBuffer): BodyModel {
  if (buffer.byteLength < 12 || String.fromCharCode(...new Uint8Array(buffer, 0, 4)) !== MAGIC) {
    throw new Error("Not a body model file.");
  }
  const view = new DataView(buffer);
  if (view.getUint32(4, true) !== 1) throw new Error("Unsupported body model version.");
  const length = view.getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 12, length))) as Header;
  const base = 12 + length;
  const read = ({ offset, length: count, type }: ArraySpec) =>
    type === "u16" ? new Uint16Array(buffer, base + offset, count) : new Uint8Array(buffer, base + offset, count);

  const { vertexCount, heights, weights, quantization } = header;
  const quantized = read(header.arrays.positions);
  const size = 3 * vertexCount;
  const shapes = Array.from({ length: heights.length * weights.length }, (_, s) => {
    const shape = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      const c = i % 3;
      shape[i] = quantization.min[c] + quantized[s * size + i] * quantization.scale[c];
    }
    return shape;
  });
  return {
    vertexCount,
    index: Uint16Array.from(read(header.arrays.index)),
    upper: Uint8Array.from(read(header.arrays.upper)),
    shapes,
    heights,
    weights,
    arm: header.arm,
    neck: header.neck,
    table: header.table,
  };
}

/** The segment of the sorted anchors that holds value (clamped), and how far along it is. */
function segment(anchors: number[], value: number): [number, number] {
  const last = anchors.length - 2;
  let i = 0;
  while (i < last && value > anchors[i + 1]) i++;
  const t = (value - anchors[i]) / (anchors[i + 1] - anchors[i]);
  return [i, Math.min(1, Math.max(0, t))];
}

/** How much of each shape makes the body at p: linear between neighbouring anchors on each axis. */
export function shapeWeights(model: Pick<BodyModel, "heights" | "weights">, p: BodyParams): Float64Array {
  const out = new Float64Array(model.heights.length * model.weights.length);
  const [ih, th] = segment(model.heights, p.uh);
  const [iw, tw] = segment(model.weights, p.uw);
  const n = model.weights.length;
  out[ih * n + iw] += (1 - th) * (1 - tw);
  out[ih * n + iw + 1] += (1 - th) * tw;
  out[(ih + 1) * n + iw] += th * (1 - tw);
  out[(ih + 1) * n + iw + 1] += th * tw;
  return out;
}

export function blendPositions(model: BodyModel, p: BodyParams, out = new Float32Array(3 * model.vertexCount)) {
  const w = shapeWeights(model, p);
  out.fill(0);
  model.shapes.forEach((shape, s) => {
    if (w[s] === 0) return;
    for (let i = 0; i < out.length; i++) out[i] += w[s] * shape[i];
  });
  return out;
}

/** A landmark (one point per shape, such as model.arm) for the body at p. */
export function blendPoint(model: BodyModel, points: number[][], p: BodyParams): [number, number, number] {
  const w = shapeWeights(model, p);
  const out: [number, number, number] = [0, 0, 0];
  points.forEach((point, s) => {
    for (let c = 0; c < 3; c++) out[c] += w[s] * point[c];
  });
  return out;
}

/** Real height (m) and mass (kg) of the body at p, from the baked tables. */
export function measure(model: Pick<BodyModel, "table">, p: BodyParams) {
  const { heights, weights, heightM, massKg } = model.table;
  const [ih, th] = segment(heights, p.uh);
  const [iw, tw] = segment(weights, p.uw);
  const n = weights.length;
  const at = (grid: number[]) =>
    (1 - th) * ((1 - tw) * grid[ih * n + iw] + tw * grid[ih * n + iw + 1]) +
    th * ((1 - tw) * grid[(ih + 1) * n + iw] + tw * grid[(ih + 1) * n + iw + 1]);
  return { heightM: at(heightM), massKg: at(massKg) };
}

/** The x in [lo, hi] where the increasing f reaches target, or the end it falls short of. */
function bisect(f: (x: number) => number, target: number, lo: number, hi: number) {
  if (f(lo) >= target) return lo;
  if (f(hi) <= target) return hi;
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2;
    if (f(mid) < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * The body parameters for a person, clamped to what was baked. Height mostly
 * follows uh and mass uw, but each moves both, so they are solved in turn.
 */
export function fitBody(model: Pick<BodyModel, "table">, heightCm: number, weightKg: number): BodyParams {
  const { heights, weights } = model.table;
  const [hLo, hHi] = [heights[0], heights[heights.length - 1]];
  const [wLo, wHi] = [weights[0], weights[weights.length - 1]];
  let uw = weights[Math.floor(weights.length / 2)];
  let uh = hLo;
  for (let k = 0; k < 6; k++) {
    uh = bisect((h) => measure(model, { uh: h, uw }).heightM, heightCm / 100, hLo, hHi);
    uw = bisect((w) => measure(model, { uh, uw: w }).massKg, weightKg, wLo, wHi);
  }
  return { uh, uw };
}

/** Half the body's width and depth within band of height y, and the depth's centre. */
export function torsoSection(positions: Float32Array, y: number, band = 0.02) {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    if (Math.abs(positions[i + 1] - y) > band) continue;
    minX = Math.min(minX, positions[i]);
    maxX = Math.max(maxX, positions[i]);
    minZ = Math.min(minZ, positions[i + 2]);
    maxZ = Math.max(maxZ, positions[i + 2]);
  }
  return { halfX: (maxX - minX) / 2, halfZ: (maxZ - minZ) / 2, centerZ: (maxZ + minZ) / 2 };
}

/**
 * Cloth-cloth contact: pair detection, the penalty contact energy and Divide-and-Truncate (DAT).
 * Ported from the reference's nedo/collision (hash.py, dat.py, separators.py, body.py) and
 * nedo/energy/kernels.py. This is the CPU solver's implementation; src/gpu/contactShaders.ts does
 * the same on the GPU, and the two are checked against each other.
 *
 * How the pieces fit: at the start of every substep, detection finds every vertex-triangle and
 * edge-edge pair closer than a query radius and remembers the positions it looked at (the snapshot). Truncation then keeps
 * every vertex within `budget` of its snapshot position, so no pair outside the list can come into
 * contact before the next detection, and stops listed pairs short of a plane placed between them.
 */
import type { ClothModel } from './model';
import type { ColliderData } from './types';

export const DAT_GAMMA = 0.85;
/** A vertex this close to its budget (as a fraction of it) asks for a new detection. */
export const REFRESH_AT = 1 - 1e-6;
/** Epsilon of the reference's closest_point_edge_edge (compared with squared lengths). */
export const EDGE_EPS = 1e-5;

type Positions = Float32Array | Float64Array;
type V = [number, number, number];

const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: V, s: number): V => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
const at = (x: ArrayLike<number>, i: number): V => [x[3 * i], x[3 * i + 1], x[3 * i + 2]];

/** Closest point on triangle abc to p, and its barycentric coordinates (triangle_closest_point). */
export function triangleClosest(a: V, b: V, c: V, p: V): { point: V; bary: V } {
  const ab = sub(b, a), ac = sub(c, a);
  const normal = cross(ab, ac);
  const areaSq = dot(normal, normal);
  if (areaSq > 0) {
    const v = dot(cross(sub(p, a), ac), normal) / areaSq;
    const w = dot(cross(ab, sub(p, a)), normal) / areaSq;
    const u = 1 - v - w;
    if (Math.min(u, v, w) >= 0) return { point: add(a, add(scale(ab, v), scale(ac, w))), bary: [u, v, w] };
  }
  const vertices = [a, b, c];
  let point = a, bary: V = [1, 0, 0];
  let best = dot(sub(p, a), sub(p, a));
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3;
    const edge = sub(vertices[j], vertices[i]);
    const lengthSq = dot(edge, edge);
    if (!(lengthSq > 0)) continue;
    const t = clamp(dot(sub(p, vertices[i]), edge) / lengthSq, 0, 1);
    const candidate = add(vertices[i], scale(edge, t));
    const distance = dot(sub(p, candidate), sub(p, candidate));
    if (distance < best) {
      best = distance;
      point = candidate;
      bary = [0, 0, 0];
      bary[i] = 1 - t;
      bary[j] = t;
    }
  }
  return { point, bary };
}

/** Parameters (s, t) of the closest points of segments p1-q1 and p2-q2. */
export function segmentClosest(p1: V, q1: V, p2: V, q2: V, epsilon: number): [number, number] {
  const d1 = sub(q1, p1), d2 = sub(q2, p2), r = sub(p1, p2);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  if (a <= epsilon && e <= epsilon) return [0, 0];
  if (a <= epsilon) return [0, clamp(f / e, 0, 1)];
  const c = dot(d1, r);
  if (e <= epsilon) return [clamp(-c / a, 0, 1), 0];
  const b = dot(d1, d2);
  const denominator = a * e - b * b;
  let s = denominator !== 0 ? clamp((b * f - c * e) / denominator, 0, 1) : 0;
  let t = (b * s + f) / e;
  if (t < 0) {
    t = 0;
    s = clamp(-c / a, 0, 1);
  } else if (t > 1) {
    t = 1;
    s = clamp((b - c) / a, 0, 1);
  }
  return [s, t];
}

/** Separation vector and the four corner weights of a pair (vertex-triangle or edge-edge). */
function pairGeometry(isVt: boolean, x0: V, x1: V, x2: V, x3: V): { separation: V; weights: number[] } {
  if (isVt) {
    const { point, bary } = triangleClosest(x1, x2, x3, x0);
    return { separation: sub(x0, point), weights: [1, -bary[0], -bary[1], -bary[2]] };
  }
  const [s, t] = segmentClosest(x0, x1, x2, x3, EDGE_EPS);
  const first = add(x0, scale(sub(x1, x0), s)), second = add(x2, scale(sub(x3, x2), t));
  return { separation: sub(first, second), weights: [1 - s, s, t - 1, -t] };
}

// --- Divide and Truncate: separating planes (separators.py) ---

const SMALL = 1e-9;
const separationEps = (magnitude: number) => Math.max(1e-6, 4 * 1.1920929e-7 * magnitude);
const pairEps = (...points: V[]) => separationEps(Math.max(1, ...points.flatMap((p) => p.map(Math.abs))));

interface Separator { valid: boolean; n: V; support: V; gap: number }

function certify(rawN: V, positive: V[], negative: V[]): Separator {
  const length = Math.hypot(...rawN);
  if (length <= SMALL) return { valid: false, n: [0, 0, 0], support: negative[0], gap: 0 };
  const n = scale(rawN, 1 / length);
  const origin = negative[0];
  let positiveMin = Infinity;
  for (const p of positive) positiveMin = Math.min(positiveMin, dot(n, sub(p, origin)));
  let support = negative[0], negativeMax = 0;
  for (let i = 1; i < negative.length; i++) {
    const projection = dot(n, sub(negative[i], origin));
    if (projection > negativeMax) {
      negativeMax = projection;
      support = negative[i];
    }
  }
  const gap = positiveMin - negativeMax;
  return { valid: gap > 0, n, support, gap };
}

function certifyUnoriented(axis: V, positive: V[], negative: V[]): Separator {
  const forward = certify(axis, positive, negative);
  return forward.valid ? forward : certify(scale(axis, -1), positive, negative);
}

function featureCross(u: V, v: V): V {
  const u2 = dot(u, u), v2 = dot(v, v);
  if (u2 <= SMALL * SMALL || v2 <= SMALL * SMALL) return [0, 0, 0];
  const c = cross(u, v);
  const c2 = dot(c, c);
  if (c2 <= 1e-8 * u2 * v2) return [0, 0, 0];
  return scale(c, 1 / Math.sqrt(c2));
}

function closestOnSegment(p: V, a: V, b: V): V {
  const d = sub(b, a);
  const d2 = dot(d, d);
  if (d2 <= SMALL * SMALL) return a;
  if (dot(sub(p, a), sub(p, a)) <= dot(sub(p, b), sub(p, b))) {
    return add(a, scale(d, clamp(dot(sub(p, a), d) / d2, 0, 1)));
  }
  return sub(b, scale(d, clamp(dot(sub(p, b), scale(d, -1)) / d2, 0, 1)));
}

function vtSeparator(v: V, a: V, b: V, c: V, eps: number): Separator {
  const positive = [v], negative = [a, b, c];
  let best = certifyUnoriented(sub(v, triangleClosest(a, b, c, v).point), positive, negative);
  if (best.valid && best.gap >= 2 * eps) return best;
  if (!best.valid) best = { valid: false, n: [0, 0, 0], support: a, gap: 0 };
  const faceNormal = featureCross(sub(b, a), sub(c, a));
  const axes = [faceNormal, cross(faceNormal, sub(b, a)), cross(faceNormal, sub(c, a)), cross(faceNormal, sub(c, b))];
  for (const axis of axes) {
    const candidate = certifyUnoriented(axis, positive, negative);
    if (candidate.valid && candidate.gap > best.gap) best = candidate;
  }
  return best;
}

function eeSeparator(a0: V, a1: V, b0: V, b1: V, eps: number): Separator {
  const positive = [a0, a1], negative = [b0, b1];
  const da = sub(a1, a0), db = sub(b1, b0);
  const [s, t] = segmentClosest(a0, a1, b0, b1, SMALL * SMALL);
  const axis0 = sub(add(a0, scale(da, s)), add(b0, scale(db, t)));
  let best = certifyUnoriented(axis0, positive, negative);
  if (best.valid && best.gap >= 2 * eps) return best;
  if (!best.valid) best = { ...best, gap: 0 };
  const da2 = dot(da, da), db2 = dot(db, db);
  const zero: V = [0, 0, 0];
  const axes: V[] = [
    featureCross(db, da),
    sub(a0, closestOnSegment(a0, b0, b1)),
    sub(a1, closestOnSegment(a1, b0, b1)),
    sub(closestOnSegment(b0, a0, a1), b0),
    sub(closestOnSegment(b1, a0, a1), b1),
    da2 > SMALL * SMALL ? sub(axis0, scale(da, dot(axis0, da) / da2)) : zero,
    db2 > SMALL * SMALL ? sub(axis0, scale(db, dot(axis0, db) / db2)) : zero,
  ];
  for (const axis of axes) {
    const candidate = certifyUnoriented(axis, positive, negative);
    if (candidate.valid && candidate.gap > best.gap) best = candidate;
  }
  return best;
}

/** A point of the plane that divides the gap in proportion to how fast each side approaches it. */
function divisionPlane(sep: Separator, positiveApproach: number, negativeApproach: number, eps: number): V {
  let ratio = 0.5;
  if (sep.gap >= 2 * eps) {
    const total = positiveApproach + negativeApproach;
    if (total > 0) ratio = negativeApproach / total;
    const lo = Math.max(0.05, eps / sep.gap);
    ratio = clamp(ratio, lo, 1 - lo);
  }
  return add(sep.support, scale(sep.n, ratio * sep.gap));
}

/** Fraction of displacement `dv` a vertex may take before it reaches the plane (n, d). */
function planeTruncation(v: V, dv: V, n: V, d: V, minDistance: number): number {
  const s0 = dot(n, sub(v, d)) - minDistance;
  const s1 = s0 + dot(n, dv);
  if (s0 < 0) return s1 >= s0 ? 1 : 0;
  if (s1 >= 0) return 1;
  return clamp((s0 / (s0 - s1)) * DAT_GAMMA, 0, 1);
}

/** Per-corner displacement fractions of one pair; all 1 when the pair needs no truncation. */
export function pairFractions(isVt: boolean, p: V[], d: V[]): number[] {
  if (d.every((v) => dot(v, v) === 0)) return [1, 1, 1, 1];
  const eps = pairEps(...p);
  const sep = isVt ? vtSeparator(p[0], p[1], p[2], p[3], eps) : eeSeparator(p[0], p[1], p[2], p[3], eps);
  if (!(sep.gap > 0)) return [1, 1, 1, 1];
  // Corners on the positive side: the vertex of a VT pair, the first edge of an EE pair.
  const positiveCount = isVt ? 1 : 2;
  let positiveApproach = 0, negativeApproach = 0;
  for (let c = 0; c < 4; c++) {
    const along = dot(sep.n, d[c]);
    if (c < positiveCount) positiveApproach = Math.max(positiveApproach, -along);
    else negativeApproach = Math.max(negativeApproach, along);
  }
  const plane = divisionPlane(sep, positiveApproach, negativeApproach, eps);
  const flipped = scale(sep.n, -1);
  return p.map((point, c) => planeTruncation(point, d[c], c < positiveCount ? sep.n : flipped, plane, eps));
}

/** Largest step along `direction` from `point` that stays within `radius` of `reference` (0..1). */
function radiusBudget(point: V, direction: V, reference: V, radius: number): number {
  const offset = sub(point, reference);
  const a = dot(direction, direction);
  if (!(Math.hypot(...add(offset, direction)) > radius && a > 0)) return 1;
  const b = 2 * dot(offset, direction);
  const c = dot(offset, offset) - radius * radius;
  const disc = Math.sqrt(Math.max(b * b - 4 * a * c, 0));
  const root = b >= 0 ? (-2 * c) / Math.max(b + disc, 1e-30) : (-b + disc) / Math.max(2 * a, 1e-30);
  return clamp(root, 0, 1);
}

// --- Detection ---

/** Mean and longest rest edge of a mesh. */
export function edgeLengths(model: ClothModel): { mean: number; longest: number } {
  const { rest, edges } = model;
  let sum = 0, longest = 0;
  for (let e = 0; e < edges.length; e += 2) {
    const a = 3 * edges[e], b = 3 * edges[e + 1];
    const length = Math.hypot(rest[a] - rest[b], rest[a + 1] - rest[b + 1], rest[a + 2] - rest[b + 2]);
    sum += length;
    longest = Math.max(longest, length);
  }
  return { mean: sum / Math.max(edges.length / 2, 1), longest };
}

/**
 * A vertex's budget when its pairs are detected: this many times what it is about to move, plus a
 * gain in speed of this many m/s (gravity adds 0.16 m/s in a 60 Hz frame).
 */
export const TRAVEL_MARGIN = 1.5;
export const TRAVEL_GAIN = 0.3;
/**
 * How often the pairs may be detected again while the cloth moves to where a substep starts its
 * iterations (the reference's 8 projections), see REFRESH below.
 */
export const START_ROUNDS = 8;

/**
 * Query radius, contact filter and movement budget for a mesh. `queryRadius` 0 means automatic:
 * at most 2 cm as in the reference, but on a finer mesh 0.6 of the mean edge, because beyond that
 * every vertex pairs with its own surroundings; at least 3 contact radii (`floor`).
 *
 * REFRESH. No vertex may move further than its budget (gamma * radius / 2) from where it was when
 * the pairs were detected: within that distance no two parts of the cloth can meet that are not
 * listed. The budget is not a speed limit. When a vertex reaches it, the pairs are detected again
 * where the cloth is now and the vertex goes on (as the reference does): up to START_ROUNDS times
 * on the way to the start of the iterations, and once after every iteration. Cloth in front of a
 * hand or a knee, or under a collider that moves fast, can therefore get out of its way however
 * fast that is; held to one budget per substep it could not, and the collider went through it.
 *
 * RADII. Cloth that moves slowly needs no 2 cm of room, and every pair within the radius costs
 * time in every iteration. With the automatic radius each vertex has its own, by how far it is
 * about to move when the pairs are detected (see `travelRadius` and TRAVEL_MARGIN), between the
 * floor and the largest; what moves faster than the largest allows detects again. A triangle or
 * an edge has the largest radius of its vertices, and two of them are a pair when they are closer
 * than the mean of their radii: what is not listed is then further apart than the two budgets
 * together, as with one radius for all. A radius given by the caller is everyone's.
 *
 * Rings: neighbouring triangles of a coarse mesh are far apart at rest, so they can be contact
 * pairs (1 = skip only pairs that share a vertex) and a fold cannot pass through its own
 * neighbours. On a fine mesh they would always be in contact, so the reference's two rings apply.
 */
/**
 * The largest log step scale the optimizer may carry on to its next iteration (the reference's
 * `max_log_scale`): the distance Divide and Truncate lets a vertex move in a substep. A larger
 * scale moves nothing further and only feeds on itself. Without cloth-cloth contact nothing
 * truncates, and the allowance of the full automatic query radius is taken.
 */
export function stepScaleCap(selfContact: boolean, budget: number, meanEdge: number, queryRadius: number,
                             contactRadius: number) {
  return Math.log(selfContact ? budget : contactSettings(meanEdge, queryRadius, contactRadius).budget);
}

export function contactSettings(meanEdge: number, queryRadius: number, contactRadius: number) {
  let radius = queryRadius, floor = queryRadius;
  if (!(radius > 0)) {
    floor = 3 * contactRadius;
    radius = Math.max(Math.min(0.02, 0.6 * meanEdge), floor);
  }
  const rings = meanEdge > 6 * contactRadius ? 1 : 2;
  return { radius, floor, rings, budget: DAT_GAMMA * radius * 0.5 };
}

/** The query radius of a vertex that is about to move `travel` in a substep of `dt` (see RADII above). */
export function travelRadius(travel: number, dt: number, floor: number, largest: number) {
  return Math.min(largest, Math.max(floor, (TRAVEL_MARGIN * travel + TRAVEL_GAIN * dt) / (DAT_GAMMA * 0.5)));
}

/**
 * Squared distance from vertex p to triangle abc, all given as offsets into `x`. Same arithmetic as
 * `triangleClosest`, without allocating: detection runs this for every candidate pair every substep.
 */
function pointTriangleDistanceSq(x: Positions, p: number, a: number, b: number, c: number): number {
  const ax = x[a], ay = x[a + 1], az = x[a + 2];
  const abx = x[b] - ax, aby = x[b + 1] - ay, abz = x[b + 2] - az;
  const acx = x[c] - ax, acy = x[c + 1] - ay, acz = x[c + 2] - az;
  const apx = x[p] - ax, apy = x[p + 1] - ay, apz = x[p + 2] - az;
  const nx = aby * acz - abz * acy, ny = abz * acx - abx * acz, nz = abx * acy - aby * acx;
  const areaSq = nx * nx + ny * ny + nz * nz;
  if (areaSq > 0) {
    const v = ((apy * acz - apz * acy) * nx + (apz * acx - apx * acz) * ny + (apx * acy - apy * acx) * nz) / areaSq;
    const w = ((aby * apz - abz * apy) * nx + (abz * apx - abx * apz) * ny + (abx * apy - aby * apx) * nz) / areaSq;
    if (v >= 0 && w >= 0 && 1 - v - w >= 0) {
      const dx = apx - (v * abx + w * acx), dy = apy - (v * aby + w * acy), dz = apz - (v * abz + w * acz);
      return dx * dx + dy * dy + dz * dz;
    }
  }
  let best = apx * apx + apy * apy + apz * apz;
  best = Math.min(best, pointSegmentDistanceSq(x, p, a, b), pointSegmentDistanceSq(x, p, b, c), pointSegmentDistanceSq(x, p, c, a));
  return best;
}

function pointSegmentDistanceSq(x: Positions, p: number, a: number, b: number): number {
  const ex = x[b] - x[a], ey = x[b + 1] - x[a + 1], ez = x[b + 2] - x[a + 2];
  const px = x[p] - x[a], py = x[p + 1] - x[a + 1], pz = x[p + 2] - x[a + 2];
  const lengthSq = ex * ex + ey * ey + ez * ez;
  if (!(lengthSq > 0)) return Infinity;
  const t = clamp((px * ex + py * ey + pz * ez) / lengthSq, 0, 1);
  const dx = px - t * ex, dy = py - t * ey, dz = pz - t * ez;
  return dx * dx + dy * dy + dz * dz;
}

/** Squared distance between segments p1-q1 and p2-q2 (offsets into `x`); see `segmentClosest`. */
function segmentDistanceSq(x: Positions, p1: number, q1: number, p2: number, q2: number): number {
  const d1x = x[q1] - x[p1], d1y = x[q1 + 1] - x[p1 + 1], d1z = x[q1 + 2] - x[p1 + 2];
  const d2x = x[q2] - x[p2], d2y = x[q2 + 1] - x[p2 + 1], d2z = x[q2 + 2] - x[p2 + 2];
  const rx = x[p1] - x[p2], ry = x[p1 + 1] - x[p2 + 1], rz = x[p1 + 2] - x[p2 + 2];
  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;
  let s = 0, t = 0;
  if (a <= EDGE_EPS && e <= EDGE_EPS) {
    // both degenerate: s = t = 0
  } else if (a <= EDGE_EPS) {
    t = clamp(f / e, 0, 1);
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= EDGE_EPS) {
      s = clamp(-c / a, 0, 1);
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denominator = a * e - b * b;
      s = denominator !== 0 ? clamp((b * f - c * e) / denominator, 0, 1) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp(-c / a, 0, 1);
      } else if (t > 1) {
        t = 1;
        s = clamp((b - c) / a, 0, 1);
      }
    }
  }
  const dx = rx + s * d1x - t * d2x, dy = ry + s * d1y - t * d2y, dz = rz + s * d1z - t * d2z;
  return dx * dx + dy * dy + dz * dz;
}

/** Uniform grid over primitive centres, stored as a hash table with counting sort. */
class Grid {
  /** Bucket h holds items[starts[h] .. starts[h + 1]); `cells` are each item's integer cell coordinates. */
  starts = new Uint32Array(2);
  items = new Uint32Array(0);
  cells = new Int32Array(0);
  /** The primitives' bounding spheres (x, y, z, r) in bucket order, so a search reads memory in sequence. */
  packed = new Float64Array(0);
  inverse = 1;
  private cursor = new Uint32Array(1);
  private mask = 0;

  /** `centers` holds 4 numbers per primitive; the first three are its centre. */
  build(centers: Float64Array, count: number, cellSize: number) {
    let size = 64;
    while (size < 4 * count) size *= 2;
    if (this.starts.length !== size + 1) {
      this.starts = new Uint32Array(size + 1);
      this.cursor = new Uint32Array(size);
    } else {
      this.starts.fill(0);
    }
    if (this.items.length < count) {
      this.items = new Uint32Array(count);
      this.cells = new Int32Array(3 * count);
      this.packed = new Float64Array(4 * count);
    }
    this.mask = size - 1;
    this.inverse = 1 / cellSize;
    const { starts, cursor, cells, items } = this;
    for (let i = 0; i < count; i++) {
      const x = Math.floor(centers[4 * i] * this.inverse);
      const y = Math.floor(centers[4 * i + 1] * this.inverse);
      const z = Math.floor(centers[4 * i + 2] * this.inverse);
      cells[3 * i] = x; cells[3 * i + 1] = y; cells[3 * i + 2] = z;
      starts[this.hash(x, y, z) + 1]++;
    }
    for (let h = 0; h < size; h++) starts[h + 1] += starts[h];
    cursor.set(starts.subarray(0, size));
    const { packed } = this;
    for (let i = 0; i < count; i++) {
      const slot = cursor[this.hash(cells[3 * i], cells[3 * i + 1], cells[3 * i + 2])]++;
      items[slot] = i;
      packed[4 * slot] = centers[4 * i]; packed[4 * slot + 1] = centers[4 * i + 1];
      packed[4 * slot + 2] = centers[4 * i + 2]; packed[4 * slot + 3] = centers[4 * i + 3];
    }
  }

  hash(x: number, y: number, z: number) {
    // Mix the three coordinates (murmur-style) so that a flat sheet does not pile into few buckets.
    let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b) ^ Math.imul(z, 0xc2b2ae35);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    return (h ^ (h >>> 13)) & this.mask;
  }
}

export class ContactTracker {
  /** Four vertex ids per pair: (vertex, triangle corners) for the first `vtCount`, then (edge a, edge b). */
  ids = new Uint32Array(4 * 1024);
  count = 0;
  vtCount = 0;
  /** CSR over vertices of the pairs they take part in; entries are pair * 4 + corner. */
  offsets: Uint32Array;
  list = new Uint32Array(4 * 1024);
  /**
   * Per pair, the slide it carries over from the substeps before (see `frictionStick`): how far its
   * two sides slid along each other and have not been let go of. All zero without sticking.
   */
  slides = new Float64Array(3 * 1024);
  /** Positions the current pair list was detected at. */
  reference: Float64Array;
  /** The largest query radius of the last detection, and each vertex's own (see RADII). */
  queryRadius = 0;
  radii: Float64Array;
  /** Bumped on every detection. */
  version = 0;
  /** Milliseconds the last detection took. */
  detectMs = 0;
  /**
   * Contact filter: 1 skips only pairs that share a vertex; 2 (the reference's default) also skips
   * pairs whose vertices are graph neighbours. See `contactSettings`.
   */
  rings = 2;
  private faceSpheres: Float64Array;
  private edgeSpheres: Float64Array;
  private faceGrid = new Grid();
  private edgeGrid = new Grid();

  constructor(readonly model: ClothModel) {
    const n = model.vertexCount;
    this.offsets = new Uint32Array(n + 1);
    this.reference = new Float64Array(3 * n);
    this.radii = new Float64Array(n);
    this.faceSpheres = new Float64Array(4 * model.faceCount);
    this.edgeSpheres = new Float64Array(2 * model.edges.length); // 4 per edge
  }

  /** Set by `truncate`: a vertex reached its budget. */
  refresh = false;

  /** Forget the snapshot (after a reset or while self-contact is switched off). */
  reset() {
    this.version = 0;
    this.count = this.vtCount = 0;
  }

  private push(a: number, b: number, c: number, d: number) {
    if (4 * this.count + 4 > this.ids.length) {
      const grown = new Uint32Array(this.ids.length * 2);
      grown.set(this.ids);
      this.ids = grown;
    }
    const o = 4 * this.count++;
    this.ids[o] = a; this.ids[o + 1] = b; this.ids[o + 2] = c; this.ids[o + 3] = d;
  }

  /** Whether b is a itself or (with two rings) one of its graph neighbours: the reference's contact filter. */
  private near(a: number, b: number) {
    if (this.rings === 1) return a === b;
    const { neighborOffsets, neighbors } = this.model;
    for (let e = neighborOffsets[a]; e < neighborOffsets[a + 1]; e++) if (neighbors[e] === b) return true;
    return false;
  }

  /**
   * Find all vertex-triangle and edge-edge pairs closer than `radius`, skipping topological
   * neighbours. With `keep`, a pair that was listed before keeps the slide it carries. With
   * `ownRadii`, each vertex has its radius in `radii` (none above `radius`), and a pair is listed
   * when it is closer than the mean of its two sides' radii, a side's being its largest.
   */
  detect(x: Positions, radius: number, keep = false, ownRadii = false) {
    if (!ownRadii) this.radii.fill(radius);
    const { radii } = this;
    const { model, faceSpheres, edgeSpheres } = this;
    const old = keep && this.count ? {
      ids: this.ids.slice(0, 4 * this.count), offsets: this.offsets.slice(), list: this.list.slice(0, 4 * this.count),
      slides: this.slides.slice(0, 3 * this.count), vtCount: this.vtCount,
    } : undefined;
    const { faces, edges, vertexCount, faceCount } = model;
    const edgeCount = edges.length / 2;
    const started = performance.now();
    this.reference.set(x);
    this.queryRadius = radius;
    this.version++;
    this.count = 0;

    // Vertex-triangle: a grid over the triangles' bounding spheres.
    let largest = 0;
    for (let f = 0; f < faceCount; f++) {
      const a = 3 * faces[3 * f], b = 3 * faces[3 * f + 1], c = 3 * faces[3 * f + 2];
      let r = 0;
      for (let k = 0; k < 3; k++) {
        const lo = Math.min(x[a + k], x[b + k], x[c + k]), hi = Math.max(x[a + k], x[b + k], x[c + k]);
        faceSpheres[4 * f + k] = 0.5 * (lo + hi);
      }
      for (const o of [a, b, c]) {
        r = Math.max(r, Math.hypot(x[o] - faceSpheres[4 * f], x[o + 1] - faceSpheres[4 * f + 1], x[o + 2] - faceSpheres[4 * f + 2]));
      }
      faceSpheres[4 * f + 3] = r;
      largest = Math.max(largest, r);
    }
    this.faceGrid.build(faceSpheres, faceCount, (radius + largest) * 1.001 + 1e-9);
    let grid = this.faceGrid;
    const facePacked = grid.packed;
    for (let v = 0; v < vertexCount; v++) {
      const px = x[3 * v], py = x[3 * v + 1], pz = x[3 * v + 2];
      const cx = Math.floor(px * grid.inverse), cy = Math.floor(py * grid.inverse), cz = Math.floor(pz * grid.inverse);
      for (let z = cz - 1; z <= cz + 1; z++) for (let y = cy - 1; y <= cy + 1; y++) for (let xc = cx - 1; xc <= cx + 1; xc++) {
        const h = grid.hash(xc, y, z);
        for (let e = grid.starts[h], end = grid.starts[h + 1]; e < end; e++) {
          const dx = px - facePacked[4 * e], dy = py - facePacked[4 * e + 1], dz = pz - facePacked[4 * e + 2];
          const reach = facePacked[4 * e + 3] + radius;
          if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
          const f = grid.items[e];
          // Different cells can share a bucket; keep only the cell that was asked for.
          if (grid.cells[3 * f] !== xc || grid.cells[3 * f + 1] !== y || grid.cells[3 * f + 2] !== z) continue;
          const a = faces[3 * f], b = faces[3 * f + 1], c = faces[3 * f + 2];
          const radiusSq = (0.5 * (radii[v] + Math.max(radii[a], radii[b], radii[c]))) ** 2;
          // Distance from the vertex to the triangle's bounding box.
          let gapSq = 0;
          for (let k = 0; k < 3; k++) {
            const pk = x[3 * v + k], ak = x[3 * a + k], bk = x[3 * b + k], ck = x[3 * c + k];
            const gap = Math.max(Math.min(ak, bk, ck) - pk, pk - Math.max(ak, bk, ck), 0);
            gapSq += gap * gap;
          }
          if (gapSq >= radiusSq) continue;
          if (this.near(v, a) || this.near(v, b) || this.near(v, c)) continue;
          if (pointTriangleDistanceSq(x, 3 * v, 3 * a, 3 * b, 3 * c) < radiusSq) this.push(v, a, b, c);
        }
      }
    }
    this.vtCount = this.count;

    // Edge-edge: a grid over the edges' midpoints; each unordered pair is reported once.
    largest = 0;
    for (let e = 0; e < edgeCount; e++) {
      const a = 3 * edges[2 * e], b = 3 * edges[2 * e + 1];
      for (let k = 0; k < 3; k++) edgeSpheres[4 * e + k] = 0.5 * (x[a + k] + x[b + k]);
      const r = 0.5 * Math.hypot(x[a] - x[b], x[a + 1] - x[b + 1], x[a + 2] - x[b + 2]);
      edgeSpheres[4 * e + 3] = r;
      largest = Math.max(largest, r);
    }
    this.edgeGrid.build(edgeSpheres, edgeCount, (radius + 2 * largest) * 1.001 + 1e-9);
    grid = this.edgeGrid;
    const { starts, items, cells, packed } = grid;
    const { neighborOffsets, neighbors } = model;
    const { rings } = this;
    for (let first = 0; first < edgeCount; first++) {
      const mx = edgeSpheres[4 * first], my = edgeSpheres[4 * first + 1], mz = edgeSpheres[4 * first + 2];
      const a0 = edges[2 * first], a1 = edges[2 * first + 1];
      const cx = cells[3 * first], cy = cells[3 * first + 1], cz = cells[3 * first + 2];
      const ownReach = edgeSpheres[4 * first + 3] + radius;
      // Each unordered pair is visited once: from the edge whose cell comes first in (z, y, x)
      // order, or within one cell from the edge with the lower index. So only the own cell and the
      // 13 "forward" neighbours are searched.
      for (let n = 13; n < 27; n++) {
        const xc = cx + (n % 3) - 1, y = cy + (Math.floor(n / 3) % 3) - 1, z = cz + Math.floor(n / 9) - 1;
        const h = grid.hash(xc, y, z);
        for (let e = starts[h], end = starts[h + 1]; e < end; e++) {
          const dx = mx - packed[4 * e], dy = my - packed[4 * e + 1], dz = mz - packed[4 * e + 2];
          const reach = ownReach + packed[4 * e + 3];
          if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
          const second = items[e];
          if (n === 13 && second <= first) continue;
          if (cells[3 * second] !== xc || cells[3 * second + 1] !== y || cells[3 * second + 2] !== z) continue;
          const b0 = edges[2 * second], b1 = edges[2 * second + 1];
          const radiusSq = (0.5 * (Math.max(radii[a0], radii[a1]) + Math.max(radii[b0], radii[b1]))) ** 2;
          // Distance between the two edges' bounding boxes.
          let gapSq = 0;
          for (let k = 0; k < 3; k++) {
            const p = x[3 * a0 + k], q = x[3 * a1 + k], u = x[3 * b0 + k], w = x[3 * b1 + k];
            const gap = Math.max(Math.min(p, q) - Math.max(u, w), Math.min(u, w) - Math.max(p, q), 0);
            gapSq += gap * gap;
          }
          if (gapSq >= radiusSq) continue;
          if (a0 === b0 || a0 === b1 || a1 === b0 || a1 === b1) continue;
          // The two-ring filter, inlined: skip the pair if an end of one edge neighbours an end of the other.
          if (rings === 2) {
            let close = false;
            for (let k = neighborOffsets[a0], kEnd = neighborOffsets[a0 + 1]; k < kEnd && !close; k++) {
              close = neighbors[k] === b0 || neighbors[k] === b1;
            }
            for (let k = neighborOffsets[a1], kEnd = neighborOffsets[a1 + 1]; k < kEnd && !close; k++) {
              close = neighbors[k] === b0 || neighbors[k] === b1;
            }
            if (close) continue;
          }
          if (segmentDistanceSq(x, 3 * a0, 3 * a1, 3 * b0, 3 * b1) < radiusSq) {
            // Lower edge index first, so the list does not depend on the grid's cell order.
            if (first < second) this.push(a0, a1, b0, b1);
            else this.push(b0, b1, a0, a1);
          }
        }
      }
    }

    // Which pairs each vertex takes part in, so per-vertex code can gather instead of scatter.
    const { offsets, ids, count } = this;
    offsets.fill(0);
    for (let i = 0; i < 4 * count; i++) offsets[ids[i] + 1]++;
    for (let v = 0; v < vertexCount; v++) offsets[v + 1] += offsets[v];
    if (this.list.length < 4 * count) this.list = new Uint32Array(this.ids.length);
    const cursor = offsets.slice(0, vertexCount);
    for (let i = 0; i < 4 * count; i++) this.list[cursor[ids[i]]++] = i;

    if (this.slides.length < 3 * count) this.slides = new Float64Array(3 * (this.ids.length / 4));
    else this.slides.fill(0, 0, 3 * count);
    if (old) {
      // The same pair as before is looked for among the old pairs of its first vertex.
      for (let pair = 0; pair < count; pair++) {
        const o = 4 * pair, v = ids[o];
        for (let e = old.offsets[v]; e < old.offsets[v + 1]; e++) {
          const q = old.list[e];
          if (q & 3 || (q < 4 * old.vtCount) !== (pair < this.vtCount)) continue;
          if (old.ids[q + 1] !== ids[o + 1] || old.ids[q + 2] !== ids[o + 2] || old.ids[q + 3] !== ids[o + 3]) continue;
          for (let k = 0; k < 3; k++) this.slides[3 * pair + k] = old.slides[3 * (q >> 2) + k];
          break;
        }
      }
    }
    this.detectMs = performance.now() - started;
  }

  /**
   * Penalty contact and lagged-load friction between the listed pairs at `x`; `current` holds the
   * positions at the start of the substep. Friction acts on how far the two sides slid along each
   * other in this substep plus the slide the pair carries. Returns the energy and adds its gradient
   * to `gradient`.
   */
  energy(x: Float64Array, current: Float64Array, radius: number, stiffness: number, friction: number,
         frictionEpsilon: number, gradient?: Float64Array): number {
    let energy = 0;
    for (let pair = 0; pair < this.count; pair++) {
      const id = this.ids.subarray(4 * pair, 4 * pair + 4);
      const p = [at(x, id[0]), at(x, id[1]), at(x, id[2]), at(x, id[3])];
      const { separation, weights } = pairGeometry(pair < this.vtCount, p[0], p[1], p[2], p[3]);
      const distance = Math.hypot(...separation);
      if (!(distance < radius)) continue;
      const penetration = radius - distance;
      let load = stiffness * (penetration / radius) * penetration;
      energy += (load * penetration) / 3;
      let normal: V = [0, 0, 0];
      if (distance > 0) normal = scale(separation, 1 / distance);
      else load = 0;
      let relative: V = [this.slides[3 * pair], this.slides[3 * pair + 1], this.slides[3 * pair + 2]];
      for (let c = 0; c < 4; c++) relative = add(relative, scale(sub(p[c], at(current, id[c])), weights[c]));
      const tangent = sub(relative, scale(normal, dot(relative, normal)));
      const slip = Math.hypot(...tangent);
      const frictionLoad = friction * load;
      const ratio = Math.min(slip / frictionEpsilon, 1);
      let derivative = frictionLoad;
      if (slip < frictionEpsilon) {
        energy += frictionLoad * slip * ratio * (1 - ratio / 3);
        derivative = frictionLoad * ratio * (2 - ratio);
      } else {
        energy += frictionLoad * (slip - frictionEpsilon / 3);
      }
      if (!gradient) continue;
      let force = scale(normal, -load);
      if (slip > 0) {
        let slipGradient = scale(tangent, derivative / slip);
        slipGradient = sub(slipGradient, scale(normal, dot(slipGradient, normal)));
        force = add(force, slipGradient);
      }
      for (let c = 0; c < 4; c++) {
        for (let k = 0; k < 3; k++) gradient[3 * id[c] + k] += weights[c] * force[k];
      }
    }
    return energy;
  }

  /**
   * Sticking friction, at the end of a substep that went from `current` to `x`: what a touching
   * pair slid, on top of what it carried, is carried on, up to `reach`, the length at which
   * friction is at its full strength. A pair that does not touch carries nothing.
   */
  settle(x: Float64Array, current: Float64Array, radius: number, reach: number) {
    for (let pair = 0; pair < this.count; pair++) {
      const id = this.ids.subarray(4 * pair, 4 * pair + 4);
      const p = [at(x, id[0]), at(x, id[1]), at(x, id[2]), at(x, id[3])];
      const { separation, weights } = pairGeometry(pair < this.vtCount, p[0], p[1], p[2], p[3]);
      const distance = Math.hypot(...separation);
      let slide: V = [0, 0, 0];
      if (distance < radius && distance > 0) {
        const normal = scale(separation, 1 / distance);
        let relative: V = [this.slides[3 * pair], this.slides[3 * pair + 1], this.slides[3 * pair + 2]];
        for (let c = 0; c < 4; c++) relative = add(relative, scale(sub(p[c], at(current, id[c])), weights[c]));
        slide = sub(relative, scale(normal, dot(relative, normal)));
        const slid = Math.hypot(...slide);
        if (slid > reach) slide = scale(slide, reach / slid);
      }
      this.slides.set(slide, 3 * pair);
    }
  }

  /**
   * Divide and Truncate: move from `current` toward `proposed` as far as is safe. Each vertex is
   * stopped short of the planes dividing it from its listed pairs and kept within `budget` of the
   * snapshot. Returns the truncated positions; `refresh` then says whether a vertex reached its
   * budget, and the pairs have to be detected again before the cloth can go on (see REFRESH).
   */
  truncate(proposed: Float64Array, current: Float64Array): Float64Array {
    this.refresh = false;
    const n = this.model.vertexCount;
    const fractions = new Float64Array(n).fill(1);
    for (let pair = 0; pair < this.count; pair++) {
      const id = this.ids.subarray(4 * pair, 4 * pair + 4);
      const p = [at(current, id[0]), at(current, id[1]), at(current, id[2]), at(current, id[3])];
      const d = p.map((point, c) => sub(at(proposed, id[c]), point));
      const t = pairFractions(pair < this.vtCount, p, d);
      for (let c = 0; c < 4; c++) fractions[id[c]] = Math.min(fractions[id[c]], t[c]);
    }
    const out = new Float64Array(3 * n);
    for (let v = 0; v < n; v++) {
      const point = at(current, v);
      const direction = scale(sub(at(proposed, v), point), fractions[v]);
      const reference = at(this.reference, v);
      const budget = DAT_GAMMA * this.radii[v] * 0.5;
      const step = radiusBudget(point, direction, reference, budget);
      for (let k = 0; k < 3; k++) out[3 * v + k] = point[k] + direction[k] * step;
      if (step < 1 || Math.hypot(out[3 * v] - reference[0], out[3 * v + 1] - reference[1], out[3 * v + 2] - reference[2]) >= REFRESH_AT * budget) {
        this.refresh = true;
      }
    }
    return out;
  }
}

/**
 * Number of (edge, triangle) pairs where the edge passes through the triangle. Brute force; for
 * tests and diagnostics only.
 */
export function countIntersections(model: ClothModel, x: Positions): number {
  const { faces, edges } = model;
  let count = 0;
  for (let e = 0; e < edges.length / 2; e++) {
    const i = edges[2 * e], j = edges[2 * e + 1];
    const p = at(x, i), q = at(x, j);
    const direction = sub(q, p);
    for (let f = 0; f < model.faceCount; f++) {
      const a = faces[3 * f], b = faces[3 * f + 1], c = faces[3 * f + 2];
      if (a === i || a === j || b === i || b === j || c === i || c === j) continue;
      // Moller-Trumbore, segment version.
      const pa = at(x, a);
      const e1 = sub(at(x, b), pa), e2 = sub(at(x, c), pa);
      const h = cross(direction, e2);
      const det = dot(e1, h);
      if (Math.abs(det) < 1e-18) continue;
      const s = sub(p, pa);
      const u = dot(s, h) / det;
      if (u < 0 || u > 1) continue;
      const qv = cross(s, e1);
      const v = dot(direction, qv) / det;
      if (v < 0 || u + v > 1) continue;
      const t = dot(e2, qv) / det;
      if (t > 0 && t < 1) count++;
    }
  }
  return count;
}

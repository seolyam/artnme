/**
 * WGSL for cloth-cloth contact: pair detection, the penalty force of each pair and
 * Divide-and-Truncate. The math mirrors src/contact.ts (which documents where each piece comes from
 * in the reference).
 *
 * Detection runs at the start of every substep, entirely on the GPU:
 *   1. Two hash grids are built, over the triangles (centre of the bounding box) and the edges
 *      (midpoint). Each bucket is a linked list: an element swaps itself into the bucket's head.
 *   2. Every vertex searches the triangle grid and every edge the edge grid. Every vertex, triangle
 *      and edge owns a "row" of the pair list, and a pair is appended to the rows of both its
 *      sides (atomic counters; rows have `rowCapacity` slots in `scratch`). That is what lets each
 *      vertex gather its pairs' results: WGSL has no float atomics to scatter them with.
 *   3. The rows are packed into `pairs`: per-block sums, a short serial prefix sum over the blocks,
 *      then every row writes its start into `rows` and its pairs' vertex ids into `pairs`.
 * After that, every stage is either "one invocation per pair" writing into `pairOut`, or "one
 * invocation per vertex" reading the rows it belongs to: its own, its triangles' and its edges'.
 */
import type { ClothModel } from '../model';
import { DAT_GAMMA, EDGE_EPS, REFRESH_AT, TRAVEL_GAIN, TRAVEL_MARGIN } from '../contact';
import { HEALTHY, PARAMS, WORKGROUP } from './shaders';

/**
 * Cells of the contact grids per reach (the query radius plus half the longest edge, see
 * `queryShader`). Smaller cells hold fewer triangles and edges that are out of reach, and take
 * more looking up; between 1.25 and 1.5 a detection is quickest, by about a twentieth over 1.
 */
export const CELLS_PER_REACH = 1.5;

/** Rows per block of the prefix sum. */
const BLOCK = 64;

/** Static sizes the contact shaders are compiled with. */
export interface ContactLayout {
  vertexCount: number;
  faceCount: number;
  edgeCount: number;
  /** Number of rows: one per vertex, then one per face, then one per edge. */
  rows: number;
  blocks: number;
  /** Hash table sizes (powers of two) for faces and edges. */
  tables: [number, number];
  /** Start in `adj` of the vertex-edge CSR: offsets, then entries of edge * 2 + end. */
  veOffsets: number;
  veList: number;
}

export function contactLayout(model: ClothModel, veOffsets: number, veList: number): ContactLayout {
  const table = (count: number) => {
    let size = 64;
    while (size < 2 * count) size *= 2;
    return size;
  };
  const edgeCount = model.edges.length / 2;
  const rows = model.vertexCount + model.faceCount + edgeCount;
  return {
    vertexCount: model.vertexCount, faceCount: model.faceCount, edgeCount,
    rows, blocks: Math.ceil(rows / BLOCK),
    tables: [table(model.faceCount), table(edgeCount)],
    veOffsets, veList,
  };
}

const CONTACT_MATH = /* wgsl */ `
const SMALL = 1e-9;
struct TriHit { point: vec3f, bary: vec3f }
struct Separator { valid: bool, n: vec3f, support: vec3f, gap: f32 }

fn triangleClosest(a: vec3f, b: vec3f, c: vec3f, p: vec3f) -> TriHit {
  let ab = b - a;
  let ac = c - a;
  let normal = cross(ab, ac);
  let areaSq = dot(normal, normal);
  if (areaSq > 0.0) {
    let v = dot(cross(p - a, ac), normal) / areaSq;
    let w = dot(cross(ab, p - a), normal) / areaSq;
    let u = 1.0 - v - w;
    if (min(u, min(v, w)) >= 0.0) { return TriHit(a + v * ab + w * ac, vec3f(u, v, w)); }
  }
  var vertices = array<vec3f, 3>(a, b, c);
  var closest = a;
  var bary = vec3f(1.0, 0.0, 0.0);
  var best = dot(p - a, p - a);
  for (var i = 0u; i < 3u; i++) {
    let j = (i + 1u) % 3u;
    let edge = vertices[j] - vertices[i];
    let lengthSq = dot(edge, edge);
    if (lengthSq > 0.0) {
      let t = clamp(dot(p - vertices[i], edge) / lengthSq, 0.0, 1.0);
      let candidate = vertices[i] + t * edge;
      let distance = dot(p - candidate, p - candidate);
      if (distance < best) {
        best = distance;
        closest = candidate;
        bary = vec3f(0.0);
        bary[i] = 1.0 - t;
        bary[j] = t;
      }
    }
  }
  return TriHit(closest, bary);
}

fn segmentClosest(p1: vec3f, q1: vec3f, p2: vec3f, q2: vec3f, epsilon: f32) -> vec2f {
  let d1 = q1 - p1;
  let d2 = q2 - p2;
  let r = p1 - p2;
  let a = dot(d1, d1);
  let e = dot(d2, d2);
  let f = dot(d2, r);
  if (a <= epsilon && e <= epsilon) { return vec2f(0.0); }
  if (a <= epsilon) { return vec2f(0.0, clamp(f / e, 0.0, 1.0)); }
  let c = dot(d1, r);
  if (e <= epsilon) { return vec2f(clamp(-c / a, 0.0, 1.0), 0.0); }
  let b = dot(d1, d2);
  let denominator = a * e - b * b;
  var s = 0.0;
  if (denominator != 0.0) { s = clamp((b * f - c * e) / denominator, 0.0, 1.0); }
  var t = (b * s + f) / e;
  if (t < 0.0) {
    t = 0.0;
    s = clamp(-c / a, 0.0, 1.0);
  } else if (t > 1.0) {
    t = 1.0;
    s = clamp((b - c) / a, 0.0, 1.0);
  }
  return vec2f(s, t);
}
`;

const SEPARATORS = /* wgsl */ `
fn certify(rawN: vec3f, positiveIn: array<vec3f, 3>, positiveCount: u32,
           negativeIn: array<vec3f, 3>, negativeCount: u32) -> Separator {
  var positive = positiveIn;
  var negative = negativeIn;
  let len = length(rawN);
  if (len <= SMALL) { return Separator(false, vec3f(0.0), negative[0], 0.0); }
  let n = rawN / len;
  let origin = negative[0];
  var positiveMin = dot(n, positive[0] - origin);
  for (var i = 1u; i < positiveCount; i++) { positiveMin = min(positiveMin, dot(n, positive[i] - origin)); }
  var support = negative[0];
  var negativeMax = 0.0;
  for (var i = 1u; i < negativeCount; i++) {
    let projection = dot(n, negative[i] - origin);
    if (projection > negativeMax) {
      negativeMax = projection;
      support = negative[i];
    }
  }
  let gap = positiveMin - negativeMax;
  return Separator(gap > 0.0, n, support, gap);
}

fn certifyUnoriented(axis: vec3f, positive: array<vec3f, 3>, positiveCount: u32,
                     negative: array<vec3f, 3>, negativeCount: u32) -> Separator {
  let forward = certify(axis, positive, positiveCount, negative, negativeCount);
  if (forward.valid) { return forward; }
  return certify(-axis, positive, positiveCount, negative, negativeCount);
}

fn featureCross(u: vec3f, v: vec3f) -> vec3f {
  let u2 = dot(u, u);
  let v2 = dot(v, v);
  if (u2 <= SMALL * SMALL || v2 <= SMALL * SMALL) { return vec3f(0.0); }
  let c = cross(u, v);
  let c2 = dot(c, c);
  if (c2 <= 1e-8 * u2 * v2) { return vec3f(0.0); }
  return c / sqrt(c2);
}

fn closestOnSegment(p: vec3f, a: vec3f, b: vec3f) -> vec3f {
  let d = b - a;
  let d2 = dot(d, d);
  if (d2 <= SMALL * SMALL) { return a; }
  if (dot(p - a, p - a) <= dot(p - b, p - b)) { return a + clamp(dot(p - a, d) / d2, 0.0, 1.0) * d; }
  return b - clamp(dot(p - b, -d) / d2, 0.0, 1.0) * d;
}

fn vtSeparator(v: vec3f, a: vec3f, b: vec3f, c: vec3f, eps: f32) -> Separator {
  let positive = array<vec3f, 3>(v, v, v);
  let negative = array<vec3f, 3>(a, b, c);
  var best = certifyUnoriented(v - triangleClosest(a, b, c, v).point, positive, 1u, negative, 3u);
  if (best.valid && best.gap >= 2.0 * eps) { return best; }
  if (!best.valid) { best = Separator(false, vec3f(0.0), a, 0.0); }
  let faceNormal = featureCross(b - a, c - a);
  var axes = array<vec3f, 4>(faceNormal, cross(faceNormal, b - a), cross(faceNormal, c - a), cross(faceNormal, c - b));
  for (var i = 0u; i < 4u; i++) {
    let candidate = certifyUnoriented(axes[i], positive, 1u, negative, 3u);
    if (candidate.valid && candidate.gap > best.gap) { best = candidate; }
  }
  return best;
}

fn eeSeparator(a0: vec3f, a1: vec3f, b0: vec3f, b1: vec3f, eps: f32) -> Separator {
  let positive = array<vec3f, 3>(a0, a1, a1);
  let negative = array<vec3f, 3>(b0, b1, b1);
  let da = a1 - a0;
  let db = b1 - b0;
  let st = segmentClosest(a0, a1, b0, b1, SMALL * SMALL);
  let axis0 = a0 + st.x * da - b0 - st.y * db;
  var best = certifyUnoriented(axis0, positive, 2u, negative, 2u);
  if (best.valid && best.gap >= 2.0 * eps) { return best; }
  if (!best.valid) { best.gap = 0.0; }
  let da2 = dot(da, da);
  let db2 = dot(db, db);
  var axes = array<vec3f, 7>(
    featureCross(db, da),
    a0 - closestOnSegment(a0, b0, b1),
    a1 - closestOnSegment(a1, b0, b1),
    closestOnSegment(b0, a0, a1) - b0,
    closestOnSegment(b1, a0, a1) - b1,
    vec3f(0.0),
    vec3f(0.0),
  );
  if (da2 > SMALL * SMALL) { axes[5] = axis0 - dot(axis0, da) / da2 * da; }
  if (db2 > SMALL * SMALL) { axes[6] = axis0 - dot(axis0, db) / db2 * db; }
  for (var i = 0u; i < 7u; i++) {
    let candidate = certifyUnoriented(axes[i], positive, 2u, negative, 2u);
    if (candidate.valid && candidate.gap > best.gap) { best = candidate; }
  }
  return best;
}

fn planeTruncation(v: vec3f, dv: vec3f, n: vec3f, plane: vec3f, minDistance: f32) -> f32 {
  let s0 = dot(n, v - plane) - minDistance;
  let s1 = s0 + dot(n, dv);
  if (s0 < 0.0) {
    if (s1 >= s0) { return 1.0; }
    return 0.0;
  }
  if (s1 >= 0.0) { return 1.0; }
  return clamp(s0 / (s0 - s1) * ${DAT_GAMMA}, 0.0, 1.0);
}

fn maxAbs(v: vec3f) -> f32 { return max(abs(v.x), max(abs(v.y), abs(v.z))); }

/** Fraction of its displacement each of the pair's four corners may take. */
fn pairFractions(isVt: bool, p: array<vec3f, 4>, d: array<vec3f, 4>) -> vec4f {
  if (dot(d[0], d[0]) == 0.0 && dot(d[1], d[1]) == 0.0 && dot(d[2], d[2]) == 0.0 && dot(d[3], d[3]) == 0.0) {
    return vec4f(1.0);
  }
  let magnitude = max(max(1.0, maxAbs(p[0])), max(maxAbs(p[1]), max(maxAbs(p[2]), maxAbs(p[3]))));
  let eps = max(1e-6, 4.0 * 1.1920929e-7 * magnitude);
  var sep: Separator;
  var positiveApproach = 0.0;
  var negativeApproach = 0.0;
  var signs = vec4f(1.0, -1.0, -1.0, -1.0);
  if (isVt) {
    sep = vtSeparator(p[0], p[1], p[2], p[3], eps);
    positiveApproach = max(-dot(sep.n, d[0]), 0.0);
    negativeApproach = max(max(dot(sep.n, d[1]), dot(sep.n, d[2])), max(dot(sep.n, d[3]), 0.0));
  } else {
    sep = eeSeparator(p[0], p[1], p[2], p[3], eps);
    signs = vec4f(1.0, 1.0, -1.0, -1.0);
    positiveApproach = max(max(-dot(sep.n, d[0]), -dot(sep.n, d[1])), 0.0);
    negativeApproach = max(max(dot(sep.n, d[2]), dot(sep.n, d[3])), 0.0);
  }
  if (!(sep.gap > 0.0)) { return vec4f(1.0); }
  var ratio = 0.5;
  if (sep.gap >= 2.0 * eps) {
    let total = positiveApproach + negativeApproach;
    if (total > 0.0) { ratio = negativeApproach / total; }
    let lo = max(0.05, eps / sep.gap);
    ratio = clamp(ratio, lo, 1.0 - lo);
  }
  let plane = sep.support + (ratio * sep.gap) * sep.n;
  return vec4f(
    planeTruncation(p[0], d[0], signs.x * sep.n, plane, eps),
    planeTruncation(p[1], d[1], signs.y * sep.n, plane, eps),
    planeTruncation(p[2], d[2], signs.z * sep.n, plane, eps),
    planeTruncation(p[3], d[3], signs.w * sep.n, plane, eps),
  );
}
`;


const constants = (layout: ContactLayout) => /* wgsl */ `
const N = ${layout.vertexCount}u;
const F = ${layout.faceCount}u;
const NF = ${layout.vertexCount + layout.faceCount}u;
const ROWS = ${layout.rows}u;
const BLOCKS = ${layout.blocks}u;
const TABLE_SIZE = array<u32, 2>(${layout.tables[0]}u, ${layout.tables[1]}u);
const TABLE_BASE = array<u32, 2>(0u, ${layout.tables[0]}u);
const VE_OFFSETS = ${layout.veOffsets}u;
const VE_LIST = ${layout.veList}u;
/** Flags in the first id of a pair: an edge-edge pair; its two edges are stored in swapped order. */
const EDGE_PAIR = 0x80000000u;
const SWAPPED = 0x40000000u;
const ID_MASK = 0x3fffffffu;
`;

const FACE = /* wgsl */ `
struct Face { idx: vec4u, dm: vec4f, area: vec4f }
`;

/** Cells and buckets; shared by the grid build and the query so that both land in the same bucket. */
const GRID = /* wgsl */ `
fn bucketOf(cell: vec3i, table: u32) -> u32 {
  let c = bitcast<vec3u>(cell);
  var h = (c.x * 0x9e3779b1u) ^ (c.y * 0x85ebca6bu) ^ (c.z * 0xc2b2ae35u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  return TABLE_BASE[table] + ((h ^ (h >> 13u)) & (TABLE_SIZE[table] - 1u));
}

/** Cell of a triangle: by the centre of its bounding box. */
fn faceCell(t: vec4u) -> vec3i {
  let a = pos[t.x].xyz;
  let b = pos[t.y].xyz;
  let c = pos[t.z].xyz;
  return vec3i(floor(0.5 * (min(a, min(b, c)) + max(a, max(b, c))) * params.cell));
}

/** Cell of an edge: by its midpoint. */
fn edgeCell(e: vec2u) -> vec3i {
  return vec3i(floor(0.5 * (pos[e.x].xyz + pos[e.y].xyz) * params.cell));
}
`;

const GRID_INPUTS = /* wgsl */ `
/** A triangle or edge in its bucket: its cell and the next item + 1, and a ball around it (centre, radius). */
struct Cell { at: vec4i, ball: vec4f }
@group(0) @binding(1) var<storage, read> pos: array<vec4f>;
@group(0) @binding(2) var<storage, read> faces: array<Face>;
@group(0) @binding(3) var<storage, read> edges: array<vec2u>;
`;

/**
 * Per triangle and edge (item = face, or F + edge): link it into its bucket. `heads` holds item + 1
 * of each bucket's first element and must be zero beforehand; `cells[item]` = (cell, next + 1) and
 * the item's bounding ball, widened by half the item's query radius (the largest of its vertices'). The query meets many times more candidates than pairs, and the ball,
 * read along with the link, turns most of them away without a look at their vertices.
 */
export const gridBuildShader = (layout: ContactLayout) => PARAMS + constants(layout) + FACE + GRID_INPUTS + /* wgsl */ `
@group(0) @binding(4) var<storage, read_write> heads: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> cells: array<Cell>;
${GRID}
@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let item = gid.x;
  if (item >= ROWS - N) { return; }
  var cell: vec3i;
  var bucket: u32;
  var ball: vec4f;
  if (item < F) {
    let t = faces[item].idx;
    let a = pos[t.x];
    let b = pos[t.y];
    let c = pos[t.z];
    let low = min(a.xyz, min(b.xyz, c.xyz));
    let high = max(a.xyz, max(b.xyz, c.xyz));
    cell = faceCell(t);
    bucket = bucketOf(cell, 0u);
    ball = vec4f(0.5 * (low + high), 0.5 * (distance(low, high) + max(a.w, max(b.w, c.w))));
  } else {
    let e = edges[item - F];
    let a = pos[e.x];
    let b = pos[e.y];
    cell = edgeCell(e);
    bucket = bucketOf(cell, 1u);
    ball = vec4f(0.5 * (a.xyz + b.xyz), 0.5 * (distance(a.xyz, b.xyz) + max(a.w, b.w)));
  }
  cells[item] = Cell(vec4i(cell, i32(atomicExchange(&heads[bucket], item + 1u))), ball);
}
`;

/**
 * Per vertex and per edge: find its pairs and append each to the rows of both sides. `counts` must
 * be zero beforehand and ends up holding each row's pair count, which can exceed the row capacity.
 *
 * Triangles and edges are in the grid by their centres. The centre of one that is within the query
 * radius is no further away, along any axis, than the radius, half its own extent and half the
 * extent of what asks. `params.reach` is the radius plus half the longest edge, so a vertex looks
 * at the cells within the reach of itself and an edge at those within the reach of its bounding
 * box: far fewer than a fixed block of cells that are each a reach or more wide.
 */
export const queryShader = (layout: ContactLayout) => PARAMS + constants(layout) + FACE + GRID_INPUTS + /* wgsl */ `
@group(0) @binding(4) var<storage, read> heads: array<u32>;
@group(0) @binding(5) var<storage, read> cells: array<Cell>;
@group(0) @binding(6) var<storage, read> adj: array<u32>;
@group(0) @binding(7) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read_write> scratch: array<u32>;
${GRID}
${CONTACT_MATH}
/** The contact filter: b is a itself or, with two rings, one of a's graph neighbours. */
fn near(a: u32, b: u32) -> bool {
  if (params.rings < 1.5) { return a == b; }
  let end = adj[params.nbOffsets + a + 1u];
  for (var e = adj[params.nbOffsets + a]; e < end; e++) {
    if (adj[params.nbList + e] == b) { return true; }
  }
  return false;
}

fn vertexTriangle(v: u32, t: vec4u) -> bool {
  // A vertex's own triangles are always within reach: turn them away before their corners are read.
  if (v == t.x || v == t.y || v == t.z) { return false; }
  let radius = 0.5 * (pos[v].w + max(pos[t.x].w, max(pos[t.y].w, pos[t.z].w)));
  let radiusSq = radius * radius;
  let p = pos[v].xyz;
  let a = pos[t.x].xyz;
  let b = pos[t.y].xyz;
  let c = pos[t.z].xyz;
  let gap = max(max(min(a, min(b, c)) - p, p - max(a, max(b, c))), vec3f(0.0));
  if (dot(gap, gap) >= radiusSq) { return false; }
  if (near(v, t.x) || near(v, t.y) || near(v, t.z)) { return false; }
  let d = p - triangleClosest(a, b, c, p).point;
  return dot(d, d) < radiusSq;
}

fn edgeEdge(first: vec2u, second: vec2u) -> bool {
  // Likewise the edges that share an end with this one.
  if (first.x == second.x || first.x == second.y || first.y == second.x || first.y == second.y) { return false; }
  let radius = 0.5 * (max(pos[first.x].w, pos[first.y].w) + max(pos[second.x].w, pos[second.y].w));
  let radiusSq = radius * radius;
  let a0 = pos[first.x].xyz;
  let a1 = pos[first.y].xyz;
  let b0 = pos[second.x].xyz;
  let b1 = pos[second.y].xyz;
  let gap = max(max(min(a0, a1) - max(b0, b1), min(b0, b1) - max(a0, a1)), vec3f(0.0));
  if (dot(gap, gap) >= radiusSq) { return false; }
  if (near(first.x, second.x) || near(first.x, second.y) || near(first.y, second.x) || near(first.y, second.y)) {
    return false;
  }
  let st = segmentClosest(a0, a1, b0, b1, SMALL * SMALL);
  let d = (a0 + st.x * (a1 - a0)) - (b0 + st.y * (b1 - b0));
  return dot(d, d) < radiusSq;
}

/** Add the element on the other side of a pair to a row. */
fn append(row: u32, other: u32) {
  let k = atomicAdd(&counts[row], 1u);
  if (k < params.rowCapacity) { scratch[row * params.rowCapacity + k] = other; }
}

const BALL_SLACK = 1.001;
/** The most cells a row looks at along an axis, less one: what two reaches come to, and a bound when positions are not finite. */
const MAX_SPAN = ${Math.ceil(4 * CELLS_PER_REACH)};

/** A vertex at p (xyz, and its query radius) against the triangles of cell c. */
fn vertexCell(row: u32, p: vec4f, c: vec3i) {
  var at = heads[bucketOf(c, 0u)];
  while (at != 0u) {
    let face = at - 1u;
    let item = cells[face];
    at = u32(item.at.w);
    // Different cells can share a bucket; keep only the cell that was asked for.
    if (any(item.at.xyz != c)) { continue; }
    // Out of reach of the triangle's ball (with room for rounding): not a pair.
    let reach = (item.ball.w + 0.5 * p.w) * BALL_SLACK;
    let away = p.xyz - item.ball.xyz;
    if (dot(away, away) >= reach * reach) { continue; }
    if (vertexTriangle(row, faces[face].idx)) {
      append(row, face);
      append(N + face, row);
    }
  }
}

/** An edge against the edges of cell c; in its own cell (home) only against those after it. */
fn edgeCellPairs(own: u32, edge: vec2u, middle: vec3f, half: f32, c: vec3i, home: bool) {
  var at = heads[bucketOf(c, 1u)];
  while (at != 0u) {
    let other = at - 1u - F;
    let item = cells[at - 1u];
    at = u32(item.at.w);
    if (any(item.at.xyz != c) || (home && other <= own)) { continue; }
    let reach = (item.ball.w + half) * BALL_SLACK;
    let away = middle - item.ball.xyz;
    if (dot(away, away) >= reach * reach) { continue; }
    // Lower edge index first, as the CPU reference does.
    let theirs = edges[other];
    var hit: bool;
    if (own < other) { hit = edgeEdge(edge, theirs); } else { hit = edgeEdge(theirs, edge); }
    if (hit) {
      append(NF + own, other);
      append(NF + other, own);
    }
  }
}

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let row = gid.x;
  if (row < N) {
    let p = pos[row];
    // params.reach is for the largest radius on both sides; this side has its own.
    let reach = params.reach - 0.5 * (params.queryRadius - p.w);
    let low = vec3i(floor((p.xyz - reach) * params.cell));
    let span = clamp(vec3i(floor((p.xyz + reach) * params.cell)) - low, vec3i(0), vec3i(MAX_SPAN));
    for (var z = 0; z <= span.z; z++) {
      for (var y = 0; y <= span.y; y++) {
        for (var x = 0; x <= span.x; x++) { vertexCell(row, p, low + vec3i(x, y, z)); }
      }
    }
  } else if (row >= NF && row < ROWS) {
    // Each pair of edges is found once, from the edge whose cell comes first in (z, y, x) order:
    // an edge looks at its own cell and at those after it.
    let own = row - NF;
    let edge = edges[own];
    let a = pos[edge.x].xyz;
    let b = pos[edge.y].xyz;
    let radius = max(pos[edge.x].w, pos[edge.y].w);
    let middle = 0.5 * (a + b);
    let half = 0.5 * (distance(a, b) + radius);
    // No edge is taken to be longer than the longest the cells allow for.
    let extent = min(0.5 * abs(b - a), vec3f(params.reach)) + params.reach - 0.5 * (params.queryRadius - radius);
    let low = vec3i(floor((middle - extent) * params.cell));
    let span = clamp(vec3i(floor((middle + extent) * params.cell)) - low, vec3i(0), vec3i(MAX_SPAN));
    let cell = clamp(edgeCell(edge) - low, vec3i(0), span);
    for (var z = cell.z; z <= span.z; z++) {
      let level = z == cell.z;
      for (var y = select(0, cell.y, level); y <= span.y; y++) {
        let ahead = level && y == cell.y;
        for (var x = select(0, cell.x, ahead); x <= span.x; x++) {
          edgeCellPairs(own, edge, middle, half, low + vec3i(x, y, z), ahead && x == cell.x);
        }
      }
    }
  }
}
`;

/** Per block of rows: how many pair slots the block needs, and its longest row. */
export const blockSumShader = (layout: ContactLayout) => PARAMS + constants(layout) + /* wgsl */ `
@group(0) @binding(1) var<storage, read> counts: array<u32>;
@group(0) @binding(2) var<storage, read_write> blocks: array<vec2u>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let block = gid.x;
  if (block >= BLOCKS) { return; }
  var sum = 0u;
  var longest = 0u;
  for (var row = block * ${BLOCK}u; row < min((block + 1u) * ${BLOCK}u, ROWS); row++) {
    longest = max(longest, counts[row]);
    sum += min(counts[row], params.rowCapacity);
  }
  blocks[block] = vec2u(sum, longest);
}
`;

/**
 * One invocation: turn the block sums into block starts, clamped to the pair buffer's capacity.
 * `info` receives the workgroups for the per-pair stages (an indirect dispatch), the slots that
 * would be needed without the clamp, and the longest row; the CPU reads those to report the pair
 * count and to grow the buffers.
 */
export const blockPrefixShader = (layout: ContactLayout) => constants(layout) + /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> blocks: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> rows: array<u32>;
@group(0) @binding(3) var<storage, read_write> info: array<u32>;
@group(0) @binding(4) var<storage, read> pairs: array<vec4u>;

@compute @workgroup_size(1)
fn main() {
  let capacity = arrayLength(&pairs);
  var sum = 0u;
  var wanted = 0u;
  var longest = 0u;
  for (var block = 0u; block < BLOCKS; block++) {
    let entry = blocks[block];
    blocks[block].x = sum;
    wanted += entry.x;
    longest = max(longest, entry.y);
    sum = min(sum + entry.x, capacity);
  }
  rows[ROWS] = sum;
  info[0] = (sum + ${WORKGROUP - 1}u) / ${WORKGROUP}u;
  info[1] = 1u;
  info[2] = 1u;
  info[3] = wanted;
  info[4] = longest;
  info[5] += 1u; // detections run, for measuring
}
`;

/** Per row: its start in the pair list (rows[row]) and the vertex ids of its pairs. */
export const compactShader = (layout: ContactLayout) => PARAMS + constants(layout) + FACE + /* wgsl */ `
@group(0) @binding(1) var<storage, read> counts: array<u32>;
@group(0) @binding(2) var<storage, read> blocks: array<vec2u>;
@group(0) @binding(3) var<storage, read> scratch: array<u32>;
@group(0) @binding(4) var<storage, read> faces: array<Face>;
@group(0) @binding(5) var<storage, read> edges: array<vec2u>;
@group(0) @binding(6) var<storage, read_write> rows: array<u32>;
@group(0) @binding(7) var<storage, read_write> pairs: array<vec4u>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let row = gid.x;
  if (row >= ROWS) { return; }
  let capacity = arrayLength(&pairs);
  let block = row / ${BLOCK}u;
  var begin = blocks[block].x;
  for (var before = block * ${BLOCK}u; before < row; before++) { begin += min(counts[before], params.rowCapacity); }
  begin = min(begin, capacity);
  rows[row] = begin;
  let count = min(min(counts[row], params.rowCapacity), capacity - begin);
  for (var k = 0u; k < count; k++) {
    let other = scratch[row * params.rowCapacity + k];
    var ids: vec4u;
    if (row < N) {
      ids = vec4u(row, faces[other].idx.xyz);
    } else if (row < NF) {
      ids = vec4u(other, faces[row - N].idx.xyz);
    } else {
      // The row's own edge is stored first; the math wants the lower edge index first.
      let own = row - NF;
      var flags = EDGE_PAIR;
      if (own > other) { flags |= SWAPPED; }
      let edge = edges[own];
      ids = vec4u(edge.x | flags, edge.y, edges[other]);
    }
    pairs[begin + k] = ids;
  }
}
`;

/** Ids of a pair in the order the math uses, and how it was stored. */
const PAIR_IDS = /* wgsl */ `
struct PairIds { ids: vec4u, edges: bool, swapped: bool }
fn pairIds(stored: vec4u) -> PairIds {
  let ids = vec4u(stored.x & ID_MASK, stored.yzw);
  let edgePair = (stored.x & EDGE_PAIR) != 0u;
  if ((stored.x & SWAPPED) != 0u) { return PairIds(ids.zwxy, edgePair, true); }
  return PairIds(ids, edgePair, false);
}
`;

/**
 * Per vertex: visit every (pair, corner) the vertex takes part in. Its own row holds it as corner
 * 0; the rows of its triangles as corner 1 + triangle corner; the rows of its edges as corner 0 or
 * 1 (per-pair results of a swapped edge pair are stored swapped back, so the row's own edge always
 * comes first). `visit` is WGSL using `pair` and `corner`.
 */
const forEachPair = (visit: string) => /* wgsl */ `
  {
    let end = rows[i + 1u];
    for (var pair = rows[i]; pair < end; pair++) { let corner = 0u; ${visit} }
  }
  {
    let last = adj[params.vfOffsets + i + 1u];
    for (var e = adj[params.vfOffsets + i]; e < last; e++) {
      let entry = adj[params.vfList + e];
      let row = N + (entry >> 2u);
      let corner = 1u + (entry & 3u);
      let end = rows[row + 1u];
      for (var pair = rows[row]; pair < end; pair++) { ${visit} }
    }
  }
  {
    let last = adj[VE_OFFSETS + i + 1u];
    for (var e = adj[VE_OFFSETS + i]; e < last; e++) {
      let entry = adj[VE_LIST + e];
      let row = NF + (entry >> 1u);
      let corner = entry & 1u;
      let end = rows[row + 1u];
      for (var pair = rows[row]; pair < end; pair++) { ${visit} }
    }
  }
`;

/**
 * Per row, after a detection: every pair takes over the slide the same pair carried before the
 * detection (see `frictionStick`), or none if it is new. `pairsOld` and `rowsOld` are the list
 * before the detection, `pairSlide` the slides that go with it.
 */
export const carryShader = (layout: ContactLayout) => constants(layout) + /* wgsl */ `
@group(0) @binding(1) var<storage, read> rows: array<u32>;
@group(0) @binding(2) var<storage, read> pairs: array<vec4u>;
@group(0) @binding(3) var<storage, read> rowsOld: array<u32>;
@group(0) @binding(4) var<storage, read> pairsOld: array<vec4u>;
@group(0) @binding(5) var<storage, read> pairSlide: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> pairCarried: array<vec4f>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let row = gid.x;
  if (row >= ROWS) { return; }
  let capacity = arrayLength(&pairs);
  let first = rowsOld[row];
  let last = min(rowsOld[row + 1u], capacity);
  let end = min(rows[row + 1u], capacity);
  for (var pair = rows[row]; pair < end; pair++) {
    let ids = pairs[pair];
    var slide = vec3f(0.0);
    for (var old = first; old < last; old++) {
      if (all(pairsOld[old] == ids)) { slide = pairSlide[old].xyz; break; }
    }
    pairCarried[pair] = vec4f(slide, 0.0);
  }
}
`;

/**
 * Where the two sides of a pair are closest at the candidate, and how far they moved against each
 * other there during this substep, plus the slide the pair carries. Reads `cand`, `pos` and `pairCarried`.
 */
const PAIR_TOUCH = /* wgsl */ `
struct Touch { separation: vec3f, weights: vec4f, relative: vec3f }
fn pairTouch(pair: u32, ids: vec4u, edgePair: bool) -> Touch {
  let x0 = cand[ids.x].xyz;
  let x1 = cand[ids.y].xyz;
  let x2 = cand[ids.z].xyz;
  let x3 = cand[ids.w].xyz;
  var separation: vec3f;
  var weights: vec4f;
  if (!edgePair) {
    let hit = triangleClosest(x1, x2, x3, x0);
    separation = x0 - hit.point;
    weights = vec4f(1.0, -hit.bary);
  } else {
    let st = segmentClosest(x0, x1, x2, x3, ${EDGE_EPS});
    separation = (x0 + st.x * (x1 - x0)) - (x2 + st.y * (x3 - x2));
    weights = vec4f(1.0 - st.x, st.x, st.y - 1.0, -st.y);
  }
  var relative = weights.x * (x0 - pos[ids.x].xyz) + weights.y * (x1 - pos[ids.y].xyz)
    + weights.z * (x2 - pos[ids.z].xyz) + weights.w * (x3 - pos[ids.w].xyz);
  if (params.stick > 0.5) { relative += pairCarried[pair].xyz; }
  return Touch(separation, weights, relative);
}
`;

/** Per pair: contact + friction force (pairOut[2p].xyz) and the four corner weights (pairOut[2p + 1]). */
export const pairForceShader = (layout: ContactLayout) => PARAMS + constants(layout) + CONTACT_MATH + PAIR_IDS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> cand: array<vec4f>;
@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(0) @binding(3) var<storage, read> pairs: array<vec4u>;
@group(0) @binding(4) var<storage, read> pairCarried: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> pairOut: array<vec4f>;
` + PAIR_TOUCH + /* wgsl */ `
@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let pair = gid.x;
  if (pair >= arrayLength(&pairs)) { return; }
  let stored = pairIds(pairs[pair]);
  let touch = pairTouch(pair, stored.ids, stored.edges);
  var weights = touch.weights;
  let distance = length(touch.separation);
  let radius = params.clothRadius;
  var force = vec3f(0.0);
  if (distance < radius) {
    let penetration = radius - distance;
    var load = params.clothStiffness * (penetration / radius) * penetration;
    var normal = vec3f(0.0);
    if (distance > 0.0) { normal = touch.separation / distance; } else { load = 0.0; }
    let tangent = touch.relative - dot(touch.relative, normal) * normal;
    let slip = length(tangent);
    let frictionLoad = params.friction * load;
    let ratio = min(slip / params.frictionEpsilon, 1.0);
    var derivative = frictionLoad;
    if (slip < params.frictionEpsilon) { derivative = frictionLoad * ratio * (2.0 - ratio); }
    force = -load * normal;
    if (slip > 0.0) {
      let slipGradient = derivative * (tangent / slip);
      force += slipGradient - dot(slipGradient, normal) * normal;
    }
  }
  if (stored.swapped) { weights = weights.zwxy; }
  pairOut[2u * pair] = vec4f(force, 0.0);
  pairOut[2u * pair + 1u] = weights;
}
`;

/**
 * Per pair, at the end of a substep (sticking friction): what a touching pair slid, on top of what
 * it carried, is carried on, up to the length at which friction is at its full strength. A pair
 * that does not touch carries nothing, nor does any pair after a substep that diverged.
 */
export const pairSettleShader = (layout: ContactLayout) => PARAMS + HEALTHY + constants(layout) + CONTACT_MATH + PAIR_IDS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> cand: array<vec4f>;
@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(0) @binding(3) var<storage, read> pairs: array<vec4u>;
@group(0) @binding(4) var<storage, read> pairCarried: array<vec4f>;
@group(0) @binding(5) var<storage, read> glob: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> pairSlide: array<vec4f>;
` + PAIR_TOUCH + /* wgsl */ `
@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let pair = gid.x;
  if (pair >= arrayLength(&pairs)) { return; }
  let stored = pairIds(pairs[pair]);
  let touch = pairTouch(pair, stored.ids, stored.edges);
  let distance = length(touch.separation);
  var slide = vec3f(0.0);
  if (distance < params.clothRadius && distance > 0.0 && healthy(glob[0].x, glob[2].x)) {
    let normal = touch.separation / distance;
    slide = touch.relative - dot(touch.relative, normal) * normal;
    let slid = length(slide);
    if (slid > params.frictionEpsilon) { slide *= params.frictionEpsilon / slid; }
  }
  pairSlide[pair] = vec4f(slide, 0.0);
}
`;

/** Per vertex: add the gathered contact forces to the energy gradient. */
export const contactGatherShader = (layout: ContactLayout) => PARAMS + constants(layout) + /* wgsl */ `
@group(0) @binding(1) var<storage, read> adj: array<u32>;
@group(0) @binding(2) var<storage, read> rows: array<u32>;
@group(0) @binding(3) var<storage, read> pairOut: array<vec4f>;
@group(0) @binding(4) var<storage, read> vstatic: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> raw: array<vec4f>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount || vstatic[2u * i].w > 0.5) { return; }
  var total = vec3f(0.0);
  ${forEachPair('total += pairOut[2u * pair + 1u][corner] * pairOut[2u * pair].xyz;')}
  raw[i] = vec4f(raw[i].xyz + total, 0.0);
}
`;

/** Per pair: how much of the move from origin to proposed each corner may take (pairOut[2p]). */
export const pairPlaneShader = (layout: ContactLayout) => PARAMS + constants(layout) + CONTACT_MATH + SEPARATORS + PAIR_IDS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> origin: array<vec4f>;
@group(0) @binding(2) var<storage, read> proposed: array<vec4f>;
@group(0) @binding(3) var<storage, read> pairs: array<vec4u>;
@group(0) @binding(4) var<storage, read_write> pairOut: array<vec4f>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let pair = gid.x;
  if (pair >= arrayLength(&pairs)) { return; }
  let stored = pairIds(pairs[pair]);
  let ids = stored.ids;
  let p = array<vec3f, 4>(origin[ids.x].xyz, origin[ids.y].xyz, origin[ids.z].xyz, origin[ids.w].xyz);
  let d = array<vec3f, 4>(proposed[ids.x].xyz - p[0], proposed[ids.y].xyz - p[1],
                          proposed[ids.z].xyz - p[2], proposed[ids.w].xyz - p[3]);
  var fractions = pairFractions(!stored.edges, p, d);
  if (stored.swapped) { fractions = fractions.zwxy; }
  pairOut[2u * pair] = fractions;
}
`;

/**
 * Per vertex: take the smallest fraction among its pairs, then stay within the budget radius of the
 * substep's start position (where the pairs were detected). The prepare variant goes from there to
 * the inertial target; the iteration variant updates the candidate in place and records the applied
 * update for the optimizer.
 */
/**
 * Detecting again within a substep (see REFRESH in contact.ts). The truncation leaves in each
 * candidate's fourth component whether that vertex reached its budget. `refreshShader` turns that
 * into the workgroup counts of the stages that take a new snapshot and detect the pairs there:
 * none when no vertex did, so those stages are in every substep's command list and cost next to
 * nothing while the cloth stays within its budget. Three numbers per kind of stage, at REFRESH_ARGS.
 */
export const REFRESH_ARGS = { vertices: 0, clear: 12, rows: 24, blocks: 36, once: 48, pairs: 60 } as const;
export const REFRESH_BYTES = 72;
/** The workgroup counts of a detection that is to run, as `refreshShader` writes them. */
export function refreshArgs(layout: ContactLayout): Uint32Array<ArrayBuffer> {
  const groups = (count: number) => [Math.ceil(count / WORKGROUP), 1, 1];
  return new Uint32Array([
    ...groups(layout.vertexCount), ...groups(Math.max(layout.tables[0] + layout.tables[1], layout.rows)),
    ...groups(layout.rows), ...groups(layout.blocks), 1, 1, 1, 0, 1, 1,
  ]);
}

export const refreshShader = (layout: ContactLayout) => PARAMS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> cand: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> args: array<u32>;
@group(0) @binding(3) var<storage, read_write> info: array<u32>;

var<workgroup> reached: atomic<u32>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(local_invocation_index) lid: u32) {
  var mine = 0u;
  for (var i = lid; i < params.vertexCount; i += ${WORKGROUP}u) {
    if (cand[i].w > 0.5) { mine++; }
  }
  atomicAdd(&reached, mine);
  workgroupBarrier();
  if (lid != 0u) { return; }
  let count = atomicLoad(&reached);
  let on = min(count, 1u);
  info[6] += count; // vertices that asked for a detection, for measuring
  let full = array<u32, 5>(${[...refreshArgs(layout)].filter((_, i) => i % 3 === 0).slice(0, 5).map((v) => v + 'u').join(', ')});
  for (var k = 0u; k < 6u; k++) {
    var count = 0u;
    if (k < 5u) { count = on * full[k]; }
    args[3u * k] = count;
    args[3u * k + 1u] = 1u;
    args[3u * k + 2u] = 1u;
  }
}
`;

/** The per-pair stages of a detection that ran: as many workgroups as it found pairs for. */
export const refreshPairsShader = /* wgsl */ `
@group(0) @binding(1) var<storage, read> info: array<u32>;
@group(0) @binding(2) var<storage, read_write> args: array<u32>;

@compute @workgroup_size(1)
fn main() {
  args[${REFRESH_ARGS.pairs / 4}] = args[${REFRESH_ARGS.once / 4}] * info[0];
}
`;

/**
 * The snapshot: where the cloth is when its pairs are detected, and each vertex's query radius
 * (see RADII in src/contact.ts). On the way to the start of the iterations a vertex has the rest
 * of that way ahead of it; within the iterations, what it set out to move in the last one.
 */
export const snapshotShader = (iteration: boolean) => PARAMS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> cand: array<vec4f>;
@group(0) @binding(2) var<storage, read> proposed: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> reference: array<vec4f>;
${iteration ? '@group(0) @binding(4) var<storage, read> lastUpdate: array<vec4f>;' : ''}

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount) { return; }
  let ahead = proposed[i].xyz - cand[i].xyz${iteration ? ' + lastUpdate[i].xyz' : ''};
  let needed = (${TRAVEL_MARGIN} * length(ahead) + ${TRAVEL_GAIN} * params.dt) / ${0.5 * DAT_GAMMA};
  reference[i] = vec4f(cand[i].xyz, min(params.queryRadius, max(params.radiusFloor, needed)));
}
`;

/** Empty grids and row counts for the detection that follows. */
export const gridClearShader = /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> heads: array<u32>;
@group(0) @binding(2) var<storage, read_write> counts: array<u32>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i < arrayLength(&heads)) { heads[i] = 0u; }
  if (i < arrayLength(&counts)) { counts[i] = 0u; }
}
`;

/**
 * Divide and Truncate: move the candidate toward `proposed` as far as is safe, short of the planes
 * dividing each vertex from its listed pairs and within the budget of the snapshot. The fourth
 * component of the result says whether the vertex reached its budget (see `refreshShader`).
 */
export const truncateShader = (layout: ContactLayout, prepare: boolean) => PARAMS + constants(layout) + /* wgsl */ `
@group(0) @binding(1) var<storage, read> reference: array<vec4f>;
@group(0) @binding(2) var<storage, read> proposed: array<vec4f>;
@group(0) @binding(3) var<storage, read> adj: array<u32>;
@group(0) @binding(4) var<storage, read> rows: array<u32>;
@group(0) @binding(5) var<storage, read> pairOut: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> cand: array<vec4f>;
${prepare ? '' : `@group(0) @binding(7) var<storage, read_write> lastUpdate: array<vec4f>;
@group(0) @binding(8) var<storage, read> vstatic: array<vec4f>;`}

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount) { return; }
  let point = cand[i].xyz;
  var fraction = 1.0;
  if (params.contact > 0u && params.truncation > 0.5) {
    ${forEachPair('fraction = min(fraction, pairOut[2u * pair][corner]);')}
  }
  let direction = (proposed[i].xyz - point) * fraction;
  let offset = point - reference[i].xyz;
  // Without cloth-cloth contact, or without truncation, a budget nothing can reach.
  var radius = 1e15;
  if (params.contact > 0u && params.truncation > 0.5) { radius = ${0.5 * DAT_GAMMA} * reference[i].w; }
  let a = dot(direction, direction);
  var budget = 1.0;
  if (length(offset + direction) > radius && a > 0.0) {
    let b = 2.0 * dot(offset, direction);
    let c = dot(offset, offset) - radius * radius;
    let disc = sqrt(max(b * b - 4.0 * a * c, 0.0));
    var root = (-b + disc) / max(2.0 * a, 1e-30);
    if (b >= 0.0) { root = -2.0 * c / max(b + disc, 1e-30); }
    budget = clamp(root, 0.0, 1.0);
  }
  let moved = direction * budget;
  var reached = 0.0;
  if (budget < 1.0 || length(offset + moved) >= ${REFRESH_AT} * radius) { reached = 1.0; }
  cand[i] = vec4f(point + moved, reached);
  ${prepare ? '' : `var applied = moved;
  if (vstatic[2u * i].w > 0.5) { applied = vec3f(0.0); }
  lastUpdate[i] = vec4f(applied, 0.0);`}
}
`;

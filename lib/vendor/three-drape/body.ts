/**
 * Triangle-mesh colliders. As in the reference (nedo/collision/body.py), every cloth vertex looks
 * up the closest point of the collider at the start of a substep and the contact penalty then acts
 * against the plane through that point. The reference finds the point with Warp's mesh queries and
 * decides inside/outside by ray parity; here a bounding-volume hierarchy is built once on the CPU,
 * refitted whenever the collider moves, and the side is taken from the closest triangle's winding
 * (so collider triangles must face outward, counter-clockwise seen from outside).
 *
 * This file is the CPU side: building and refitting the hierarchy, and the reference query the CPU
 * solver uses. src/gpu/bodyShaders.ts runs the same query in WGSL.
 */

/** Triangles per leaf. */
const LEAF_SIZE = 4;
/** Deepest hierarchy the fixed-size traversal stacks can handle (see `STACK_SIZE`). */
export const STACK_SIZE = 48;

export interface BodyMesh {
  vertexCount: number;
  /** 3 vertex ids per triangle, reordered so that every leaf's triangles are contiguous. */
  faces: Uint32Array;
  nodeCount: number;
  /**
   * Per node, 16 numbers: box min xyz, unused, box max xyz, unused at the first pose, then the same
   * at the second pose. Vertices move in straight lines between the poses, so the box part of the
   * way there is the blend of the two (see `refitBody`).
   */
  boxes: Float32Array;
  /** Per node: (first child, 0) for an inner node, whose children are adjacent; (first triangle, count) for a leaf. */
  links: Uint32Array;
  /**
   * Per vertex: how far the contact surface lies outside the triangles, in metres (blended across a
   * triangle). Cloth then rests that much further out, which hides cloth triangles cutting corners.
   */
  margins: Float32Array;
  /** Largest entry of `margins`; call `fitMargins` after changing them. */
  maxMargin: number;
  /** Per node: the largest margin among its triangles' vertices, which bounds how far away the node matters. */
  nodeMargins: Float32Array;
  /** Bumped by every `refitBody`, so that a GPU copy knows when to upload again. */
  version: number;
  /**
   * The last refit's first pose was the second pose of the refit before it (a mesh sampled frame
   * after frame). A GPU copy then already holds that pose and only needs the new one.
   */
  chained: boolean;
}

/** A mesh collider's motion during one substep, as a slice of its motion during the whole `step()` call. */
export interface BodyFrame {
  body: BodyMesh;
  /** Vertex positions (xyz) at the start and at the end of the `step()` call. */
  from: Float32Array;
  to: Float32Array;
  /** The substep covers this part of the way from `from` to `to`. */
  start: number;
  end: number;
  /** Largest distance a collider vertex moves during the substep. */
  travel: number;
}

/** Build the hierarchy over `faces` (3 ids per triangle) at the given vertex positions. */
export function buildBody(positions: ArrayLike<number>, faces: ArrayLike<number>): BodyMesh {
  const triangleCount = faces.length / 3;
  const centroids = new Float32Array(triangleCount * 3);
  for (let t = 0; t < triangleCount; t++) {
    for (let k = 0; k < 3; k++) {
      centroids[3 * t + k] = (positions[3 * faces[3 * t] + k] + positions[3 * faces[3 * t + 1] + k] + positions[3 * faces[3 * t + 2] + k]) / 3;
    }
  }
  const order = Uint32Array.from({ length: triangleCount }, (_, t) => t);
  const links: number[] = [0, 0];
  // Split the range [begin, end) of `order` at the median of its widest axis until leaves are small.
  const split = (node: number, begin: number, end: number, depth: number) => {
    if (end - begin <= LEAF_SIZE || depth >= STACK_SIZE - 2) {
      links[2 * node] = begin;
      links[2 * node + 1] = end - begin;
      return;
    }
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = begin; i < end; i++) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], centroids[3 * order[i] + k]);
        hi[k] = Math.max(hi[k], centroids[3 * order[i] + k]);
      }
    }
    const axis = hi[0] - lo[0] >= hi[1] - lo[1] && hi[0] - lo[0] >= hi[2] - lo[2] ? 0 : hi[1] - lo[1] >= hi[2] - lo[2] ? 1 : 2;
    order.subarray(begin, end).sort((a, b) => centroids[3 * a + axis] - centroids[3 * b + axis]);
    const middle = (begin + end) >> 1;
    const child = links.length / 2;
    links.push(0, 0, 0, 0);
    links[2 * node] = child;
    links[2 * node + 1] = 0;
    split(child, begin, middle, depth + 1);
    split(child + 1, middle, end, depth + 1);
  };
  if (triangleCount > 0) split(0, 0, triangleCount, 0);
  const sorted = new Uint32Array(triangleCount * 3);
  for (let i = 0; i < triangleCount; i++) {
    for (let k = 0; k < 3; k++) sorted[3 * i + k] = faces[3 * order[i] + k];
  }
  const nodeCount = links.length / 2;
  const body: BodyMesh = {
    vertexCount: positions.length / 3, faces: sorted, nodeCount,
    boxes: new Float32Array(nodeCount * 16), links: Uint32Array.from(links),
    margins: new Float32Array(positions.length / 3), maxMargin: 0, nodeMargins: new Float32Array(nodeCount),
    version: 0, chained: false,
  };
  refitBody(body, positions, positions);
  return body;
}

/** Call after changing `body.margins`: updates what is derived from them. */
export function fitMargins(body: BodyMesh) {
  const { links, faces, margins, nodeMargins } = body;
  // Children are created after their parent, so a backward sweep sees them first.
  for (let node = body.nodeCount - 1; node >= 0; node--) {
    const first = links[2 * node], count = links[2 * node + 1];
    let largest = 0;
    if (count === 0) largest = Math.max(nodeMargins[first], nodeMargins[first + 1]);
    else for (let i = 3 * first; i < 3 * (first + count); i++) largest = Math.max(largest, margins[faces[i]]);
    nodeMargins[node] = largest;
  }
  body.maxMargin = body.nodeCount ? nodeMargins[0] : 0;
  body.version++;
}

/**
 * Box every node at both poses. A box blended between the two encloses the triangles blended the
 * same way, which is far tighter than one box around the whole sweep: a hand moving 8 cm in a
 * frame used to make every box near it 8 cm larger, and every cloth vertex near it test many more
 * triangles.
 */
export function refitBody(body: BodyMesh, from: ArrayLike<number>, to: ArrayLike<number>, chained = false) {
  const { boxes, links, faces } = body;
  body.chained = chained;
  // Chained: the boxes of `from` are the ones the last call made for its `to`.
  if (chained) {
    for (let o = 0; o < boxes.length; o += 16) {
      boxes[o] = boxes[o + 8]; boxes[o + 1] = boxes[o + 9]; boxes[o + 2] = boxes[o + 10];
      boxes[o + 4] = boxes[o + 12]; boxes[o + 5] = boxes[o + 13]; boxes[o + 6] = boxes[o + 14];
    }
  }
  // Children are created after their parent, so a backward sweep sees them first.
  for (let pose = chained ? 1 : 0; pose < 2; pose++) {
    const positions = pose ? to : from;
    // `| 0` keeps the index arithmetic in integers (values read from a Uint32Array are not, to the engine).
    for (let node = (body.nodeCount - 1) | 0; node >= 0; node = (node - 1) | 0) {
      const first = links[2 * node] | 0, count = links[2 * node + 1] | 0;
      const o = (16 * node + 8 * pose) | 0;
      let lx = Infinity, ly = Infinity, lz = Infinity, hx = -Infinity, hy = -Infinity, hz = -Infinity;
      if (count === 0) {
        // The children's boxes were widened already; their union needs no more.
        const c = (16 * first + 8 * pose) | 0, d = (c + 16) | 0;
        boxes[o] = Math.min(boxes[c], boxes[d]);
        boxes[o + 1] = Math.min(boxes[c + 1], boxes[d + 1]);
        boxes[o + 2] = Math.min(boxes[c + 2], boxes[d + 2]);
        boxes[o + 4] = Math.max(boxes[c + 4], boxes[d + 4]);
        boxes[o + 5] = Math.max(boxes[c + 5], boxes[d + 5]);
        boxes[o + 6] = Math.max(boxes[c + 6], boxes[d + 6]);
        continue;
      }
      const end = (3 * (first + count)) | 0;
      for (let i = (3 * first) | 0; i < end; i = (i + 1) | 0) {
        const v = (3 * faces[i]) | 0;
        const x = positions[v], y = positions[v + 1], z = positions[v + 2];
        // Two-argument min and max compile to single instructions; branches here mispredict often.
        lx = Math.min(lx, x); hx = Math.max(hx, x);
        ly = Math.min(ly, y); hy = Math.max(hy, y);
        lz = Math.min(lz, z); hz = Math.max(hz, z);
      }
      // Boxes are float32 and get blended; widen them by a few rounding steps so that they still enclose.
      boxes[o] = lx - 2e-6 * (1 + Math.abs(lx));
      boxes[o + 1] = ly - 2e-6 * (1 + Math.abs(ly));
      boxes[o + 2] = lz - 2e-6 * (1 + Math.abs(lz));
      boxes[o + 4] = hx + 2e-6 * (1 + Math.abs(hx));
      boxes[o + 5] = hy + 2e-6 * (1 + Math.abs(hy));
      boxes[o + 6] = hz + 2e-6 * (1 + Math.abs(hz));
    }
  }
  body.version++;
}

/** Closest point of triangle abc to p and its barycentric coordinates (written to `out`: point, bary). */
function closestOnTriangle(a: number[], b: number[], c: number[], p: number[], out: number[]) {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
  const cross = (u: number[], v: number[]) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const dot = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const normal = cross(ab, ac);
  const areaSq = dot(normal, normal);
  if (areaSq > 0) {
    const v = dot(cross(ap, ac), normal) / areaSq;
    const w = dot(cross(ab, ap), normal) / areaSq;
    const u = 1 - v - w;
    if (Math.min(u, v, w) >= 0) {
      for (let k = 0; k < 3; k++) out[k] = a[k] + v * ab[k] + w * ac[k];
      out[3] = u; out[4] = v; out[5] = w;
      return;
    }
  }
  const corners = [a, b, c];
  let best = dot(ap, ap);
  out[0] = a[0]; out[1] = a[1]; out[2] = a[2]; out[3] = 1; out[4] = 0; out[5] = 0;
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3;
    const from = corners[i], edge = [corners[j][0] - from[0], corners[j][1] - from[1], corners[j][2] - from[2]];
    const lengthSq = dot(edge, edge);
    if (!(lengthSq > 0)) continue;
    const t = Math.min(Math.max(((p[0] - from[0]) * edge[0] + (p[1] - from[1]) * edge[1] + (p[2] - from[2]) * edge[2]) / lengthSq, 0), 1);
    const q = [from[0] + t * edge[0], from[1] + t * edge[1], from[2] + t * edge[2]];
    const distance = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
    if (distance < best) {
      best = distance;
      out[0] = q[0]; out[1] = q[1]; out[2] = q[2];
      out[3] = out[4] = out[5] = 0;
      out[3 + i] = 1 - t;
      out[3 + j] = t;
    }
  }
}

/**
 * Contact plane of point p against the collider, if the collider is within `reach`. The closest
 * point and its side are found where the collider is at the START of the substep, where p is next
 * to it; that point is then carried along with its triangle to the end of the substep. Looking
 * for the closest point at the end instead fails on thin parts: a hand that moves further than
 * its own thickness in a substep leaves p nearer to its back, and the cloth is pushed out through
 * it. Writes the carried point (moved out by the collider's margin), the unit normal pointing out
 * of the collider and the point's motion during the substep into `out` (9 numbers). `useTree`
 * false tests every triangle instead of walking the hierarchy (for checking it).
 *
 * Where several triangles are equally close (the point is nearest to a shared edge or corner), the
 * one facing the point most squarely decides the side. `resting` turns on the two rules for cloth
 * between two parts of the collider (see BODY_RESTING and BODY_OPPOSED).
 *
 * `before` is the normal of the point's contact a substep ago, if it had one. A point that is
 * inside the collider leaves it the way it came: a surface it is behind and that faces away from
 * `before` is not its contact while there is another in reach. Without this a point that a fast
 * or thin part has overtaken is nearest to the part's far side and is pushed out there, while
 * its neighbours are pushed back out of the near side: the cloth ends up around the part, and a
 * hand swung through a skirt took the skirt with it.
 */
export function queryBody(frame: BodyFrame, p: number[], reach: number, out: Float64Array, useTree = true,
                          resting = 0, before?: ArrayLike<number>): boolean {
  const { body, from, to, start, end } = frame;
  const { faces, boxes, links, margins, nodeMargins } = body;
  let bestSq = reach * reach, bestFacing = -1, found = false;
  // A triangle counts while its contact surface (the triangle moved out by its margin) is within
  // this; a node whose largest margin does not bring it that close is skipped whole.
  const near = reach - body.maxMargin;
  // The nearest surface the point rests on (see BODY_RESTING), which goes before the nearest of all.
  let restingSq = resting > 0 ? (resting + body.maxMargin) ** 2 : -1, rests = false;
  /** Whether a node whose box is `gapSq` away can hold the contact. */
  const matters = (node: number, gapSq: number) => {
    const slack = (limit: number) => (limit + nodeMargins[node]) ** 2 * (1 + 1e-5) + 1e-12;
    return (gapSq <= bestSq * (1 + 1e-5) + 1e-12 && gapSq <= slack(near)) || (resting > 0 && gapSq <= slack(resting));
  };
  // Candidates, 11 numbers each: closest point, normal, motion, signed distance, margin.
  const candidate = new Float64Array(11), nearest = new Float64Array(11), rested = new Float64Array(11);
  // The nearest surface that faces the other way from the nearest of all (see BODY_OPPOSED).
  const opposite = new Float64Array(11);
  let nearestClose = false, hasOpposite = false, oppositeSq = 0;
  // The nearest surface the point may not leave through (see `before`), its contact if there is no other.
  const barred = new Float64Array(11);
  let hasBarred = false, barredSq = bestSq;
  // The signed distances add up to the width of the gap. The two sides of a thin part also face
  // away from each other, but the point is behind one of them by more than it is in front of the other.
  const opposes = (a: Float64Array, b: Float64Array) =>
    a[3] * b[3] + a[4] * b[4] + a[5] * b[5] < BODY_OPPOSED && a[9] + b[9] > 0;
  const corner = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const hit = [0, 0, 0, 0, 0, 0];
  const test = (t: number) => {
    for (let c = 0; c < 3; c++) {
      const v = 3 * faces[3 * t + c];
      for (let k = 0; k < 3; k++) corner[c][k] = from[v + k] + (to[v + k] - from[v + k]) * start;
    }
    const [a, b, c] = corner;
    closestOnTriangle(a, b, c, p, hit);
    const rel = [p[0] - hit[0], p[1] - hit[1], p[2] - hit[2]];
    const distanceSq = rel[0] * rel[0] + rel[1] * rel[1] + rel[2] * rel[2];
    const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
    const area = Math.hypot(n[0], n[1], n[2]), distance = Math.sqrt(distanceSq);
    const along = n[0] * rel[0] + n[1] * rel[1] + n[2] * rel[2];
    const facing = area > 0 ? (distance > 1e-7 ? Math.abs(along) / (area * distance) : 1) : 0;
    const side = along < 0 ? -1 : 1;
    const margin = hit[3] * margins[faces[3 * t]] + hit[4] * margins[faces[3 * t + 1]] + hit[5] * margins[faces[3 * t + 2]];
    for (let k = 0; k < 3; k++) {
      candidate[k] = hit[k];
      candidate[3 + k] = distance > 1e-7 ? (side * rel[k]) / distance : area > 0 ? n[k] / area : k === 1 ? 1 : 0;
      candidate[6 + k] = 0;
      for (let c = 0; c < 3; c++) candidate[6 + k] += hit[3 + c] * (to[3 * faces[3 * t + c] + k] - from[3 * faces[3 * t + c] + k]) * (end - start);
    }
    candidate[9] = distance > 1e-7 ? side * distance : 0;
    candidate[10] = margin;
    if (before && candidate[9] < 0 && candidate[3] * before[0] + candidate[4] * before[1] + candidate[5] * before[2] < 0) {
      if (distanceSq < barredSq && distance - margin < near) {
        barredSq = distanceSq;
        barred.set(candidate);
        hasBarred = true;
      }
      return;
    }
    const close = resting > 0 && distance - margin <= resting;
    if (close && along > 0 && facing > RESTING_FACING && distanceSq < restingSq) {
      restingSq = distanceSq;
      rests = true;
      rested.set(candidate);
    }
    const tolerance = 1e-5 * bestSq + 1e-12;
    const wins = (distanceSq < bestSq - tolerance || (found && distanceSq <= bestSq + tolerance && facing > bestFacing)) &&
      distance - margin < near;
    if (wins) {
      // The surface this one takes over from may be the other side of a gap the point is in.
      if (found && nearestClose && opposes(nearest, candidate) &&
          (!hasOpposite || !opposes(opposite, candidate) || bestSq < oppositeSq)) {
        opposite.set(nearest);
        oppositeSq = bestSq;
        hasOpposite = true;
      } else if (hasOpposite && !opposes(opposite, candidate)) {
        hasOpposite = false;
      }
      found = true;
      bestSq = distanceSq;
      bestFacing = facing;
      nearest.set(candidate);
      nearestClose = close;
    } else if (close && found && opposes(candidate, nearest) && (!hasOpposite || distanceSq < oppositeSq)) {
      opposite.set(candidate);
      oppositeSq = distanceSq;
      hasOpposite = true;
    }
  };
  const finish = () => {
    if (!found && !rests && !hasBarred) return false;
    let chosen = rests ? rested : found ? nearest : barred;
    let margin = chosen[10];
    const other = rests && found && opposes(rested, nearest) ? nearest : hasOpposite && opposes(opposite, chosen) ? opposite : null;
    if (other) {
      // Between two surfaces (see BODY_OPPOSED): the wider margin gives way, and the surface the
      // point is deeper into is its contact.
      const gap = chosen[9] + other[9];
      const limit = Math.max(gap / 2, Math.min(chosen[10], other[10]));
      const mine = Math.min(chosen[10], Math.max(limit, gap - other[10]));
      const theirs = Math.min(other[10], Math.max(limit, gap - chosen[10]));
      margin = mine;
      if (theirs - other[9] > mine - chosen[9]) {
        chosen = other;
        margin = theirs;
      }
    }
    for (let k = 0; k < 3; k++) {
      // The closest point is carried along with the collider to the end of the substep.
      out[k] = chosen[k] + chosen[6 + k] + margin * chosen[3 + k];
      out[3 + k] = chosen[3 + k];
      out[6 + k] = chosen[6 + k];
    }
    return true;
  };
  if (!useTree) {
    for (let t = 0; t < faces.length / 3; t++) test(t);
    return finish();
  }
  if (!body.nodeCount) return false;
  /** Squared distance from p to a node's box at the start of the substep. */
  const gapTo = (node: number) => {
    let gapSq = 0;
    for (let k = 0; k < 3; k++) {
      const o = 16 * node + k;
      const lo = boxes[o] + (boxes[o + 8] - boxes[o]) * start, hi = boxes[o + 4] + (boxes[o + 12] - boxes[o + 4]) * start;
      const gap = Math.max(lo - p[k], p[k] - hi, 0);
      gapSq += gap * gap;
    }
    return gapSq;
  };
  const stack = new Uint32Array(STACK_SIZE), gaps = new Float64Array(STACK_SIZE);
  let top = 1;
  gaps[0] = gapTo(0);
  while (top > 0) {
    const node = stack[--top];
    // Written so that a point that is not a number (a diverged cloth) is pruned at the root.
    if (!matters(node, gaps[top])) continue;
    const first = links[2 * node], count = links[2 * node + 1];
    if (count === 0) {
      // The nearer child goes on top: it usually holds the closest triangle, which prunes the other.
      const near = gapTo(first), far = gapTo(first + 1);
      const swap = far < near;
      stack[top] = swap ? first : first + 1;
      gaps[top++] = swap ? near : far;
      stack[top] = swap ? first + 1 : first;
      gaps[top++] = swap ? far : near;
    } else {
      for (let t = first; t < first + count; t++) test(t);
    }
  }
  return finish();
}

/**
 * A mesh collider can move a centimetre in a substep, five contact layers deep into the cloth,
 * where the penalty is far too steep for a few optimizer iterations. The optimizer therefore
 * starts from a guess that is already out of the collider: vertices whose inertial target lies
 * deeper than this share of the contact radius are lifted onto it. Only the starting point moves;
 * the energy is unchanged.
 */
export const BODY_START_GAP = 0.95;

/*
 * LIFTED. The way out of a collider is a correction of where a vertex is, not speed it has
 * gained: a vertex whose target was lifted leaves the substep no faster along that contact normal
 * than the collider moves along it, as after a collision without rebound. Where the collider
 * pushes the cloth ahead of itself that changes nothing. Where the cloth could not follow for a
 * few substeps (cloth-cloth contact holding it between a thigh and the trunk of a crouching
 * figure) it comes out several centimetres at once, which taken as speed is metres per second:
 * the skirt was thrown over the figure's head, stretched to a metre and stayed in knots.
 */

/**
 * A point in front of a collider surface and within this many contact radii of it (beyond the
 * margin) rests on that surface, and that is its contact even if another surface is nearer. It
 * matters where two parts of a collider close on the cloth, a hand settling on a hip: the cloth
 * on the hip ends up inside the hand's volume, and once it is past the middle of the hand the
 * nearest surface is the back of the hand, which used to push the cloth out there and leave the
 * hand wrapped in the skirt. Only triangles facing the point squarely count (RESTING_FACING):
 * next to a concave edge a point inside the collider is in front of the neighbouring triangle's
 * plane, but meets that triangle at its edge.
 */
export const BODY_RESTING = 1.5;
export const RESTING_FACING = 0.7;
/**
 * Two surfaces whose normals at the point have a dot product below this face each other, and the
 * point is in the gap between them: cloth between a hand and a thigh. Where the gap is narrower
 * than the two margins together there is no room for the cloth outside both, and whichever
 * surface was picked pushed it into the other: the cloth vanished into the leg. There the wider
 * margin gives way, as far as the gap asks and at most down to the narrower margin, and of the
 * two surfaces the one the point is deeper into becomes its contact, which holds the cloth in
 * the middle of the gap. Only surfaces within BODY_RESTING of the point count as the other side.
 */
export const BODY_OPPOSED = -0.3;

/** How far around a vertex the collider is searched: the contact layer with room for both to move. */
export function bodyReach(contactRadius: number, travel: number, margin = 0) {
  return Math.max(0.02, 4 * contactRadius) + travel + margin;
}

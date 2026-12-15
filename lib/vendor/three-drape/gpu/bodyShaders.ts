/**
 * Mesh-collider query on the GPU: the WGSL twin of `queryBody` in src/body.ts. Once per substep
 * every cloth vertex walks the collider's bounding-volume hierarchy and stores its contact plane
 * (closest point, outward normal, the point's motion during the substep) for the gradient stage.
 */
import { BODY_OPPOSED, BODY_RESTING, RESTING_FACING, STACK_SIZE } from '../body';
import { ELEMENTS, PARAMS, WORKGROUP } from './shaders';

export const bodyQueryShader = PARAMS + ELEMENTS + /* wgsl */ `
// A node's box at one pose. link: the triangle count in the top 8 bits (0: an inner node) and the
// first triangle, or the first of the two adjacent children, in the rest. margin: the largest
// margin among the node's triangles.
struct Node { lo: vec3f, link: u32, hi: vec3f, margin: f32 }
@group(0) @binding(1) var<storage, read> pos: array<vec4f>;
// Two poses of the collider, vertices (w: the vertex's margin) and boxes. Each step() writes the
// new pose over the older of the two, so which one is the start pose alternates: params.bodyOn
// is 1 when the motion runs from pose A to pose B and 2 when it runs from B to A.
@group(0) @binding(2) var<storage, read> bodyFrom: array<vec4f>;
@group(0) @binding(3) var<storage, read> bodyTo: array<vec4f>;
@group(0) @binding(4) var<storage, read> bodyFaces: array<vec4u>;
@group(0) @binding(5) var<storage, read> bodyNodes: array<Node>;
@group(0) @binding(6) var<storage, read> bodyNodes1: array<Node>;
@group(0) @binding(7) var<storage, read_write> bodyContact: array<vec4f>;
@group(0) @binding(8) var<storage, read> faces: array<Face>;

/** How far along from pose A to pose B the collider is at the start of the substep. */
fn blend() -> f32 { return select(params.bodyStart, 1.0 - params.bodyStart, params.bodyOn > 1.5); }

struct Closest { point: vec3f, bary: vec3f }
// A surface the point may be in contact with: closest point, normal, motion, signed distance, margin.
struct Candidate { point: vec3f, normal: vec3f, motion: vec3f, signed: f32, margin: f32 }

// The signed distances add up to the width of the gap; across a thin part the sum is negative.
fn opposes(a: Candidate, b: Candidate) -> bool {
  return dot(a.normal, b.normal) < ${BODY_OPPOSED} && a.signed + b.signed > 0.0;
}

/** Squared distance from p to node \`id\`'s box at the start of the substep. */
fn gapTo(id: u32, p: vec3f) -> f32 {
  let lo = mix(bodyNodes[id].lo, bodyNodes1[id].lo, blend());
  let hi = mix(bodyNodes[id].hi, bodyNodes1[id].hi, blend());
  let gap = max(max(lo - p, p - hi), vec3f(0.0));
  return dot(gap, gap);
}

/** The largest margin among node \`id\`'s triangles; like the vertices' margins, read from the newer pose. */
fn marginOf(id: u32) -> f32 { return select(bodyNodes1[id].margin, bodyNodes[id].margin, params.bodyOn > 1.5); }

fn closestOnTriangle(a: vec3f, b: vec3f, c: vec3f, p: vec3f) -> Closest {
  let ab = b - a;
  let ac = c - a;
  let ap = p - a;
  let n = cross(ab, ac);
  let areaSq = dot(n, n);
  if (areaSq > 0.0) {
    let v = dot(cross(ap, ac), n) / areaSq;
    let w = dot(cross(ab, ap), n) / areaSq;
    let u = 1.0 - v - w;
    if (min(u, min(v, w)) >= 0.0) { return Closest(a + v * ab + w * ac, vec3f(u, v, w)); }
  }
  var best = dot(ap, ap);
  var out = Closest(a, vec3f(1.0, 0.0, 0.0));
  for (var i = 0u; i < 3u; i++) {
    var tail = a; var tip = b;
    if (i == 1u) { tail = b; tip = c; } else if (i == 2u) { tail = c; tip = a; }
    let edge = tip - tail;
    let lengthSq = dot(edge, edge);
    if (!(lengthSq > 0.0)) { continue; }
    let t = clamp(dot(p - tail, edge) / lengthSq, 0.0, 1.0);
    let q = tail + t * edge;
    let d = dot(p - q, p - q);
    if (d < best) {
      best = d;
      var bary = vec3f(1.0 - t, t, 0.0);
      if (i == 1u) { bary = vec3f(0.0, 1.0 - t, t); } else if (i == 2u) { bary = vec3f(t, 0.0, 1.0 - t); }
      out = Closest(q, bary);
    }
  }
  return out;
}

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount + params.faceCount) { return; }
  // Triangles only with triangleContact; without it they have no contact.
  if (i >= params.vertexCount && params.triangles < 0.5) { bodyContact[4u * i] = vec4f(0.0); return; }
  // The vertices, then the centre of every triangle (see bodyContacts in src/cpu.ts).
  var p = pos[min(i, params.vertexCount - 1u)].xyz;
  if (i >= params.vertexCount) {
    let corners = faces[i - params.vertexCount].idx;
    p = (pos[corners.x].xyz + pos[corners.y].xyz + pos[corners.z].xyz) / 3.0;
  }
  let span = (params.bodyEnd - params.bodyStart) * select(1.0, -1.0, params.bodyOn > 1.5);
  let at = blend();
  var bestSq = params.bodyReach * params.bodyReach;
  var bestFacing = -1.0;
  var found = false;
  var nearest = Candidate(vec3f(0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0), 0.0, 0.0);
  var nearestClose = false;
  // The nearest surface the point rests on, which goes before the nearest of all (see BODY_RESTING).
  let resting = ${BODY_RESTING} * params.contactRadius;
  let largest = marginOf(0u);
  // A triangle counts while its contact surface is within this (see queryBody).
  let near = params.bodyReach - largest;
  let restingLimit = resting + largest;
  var restingSq = restingLimit * restingLimit;
  var rests = false;
  var rested = nearest;
  // The normal of the point's contact a substep ago, read before this substep's is written (see
  // 'before' in queryBody): a surface the point is behind and that faces away from it is barred.
  let remembered = bodyContact[4u * i].w > 0.5;
  let before = bodyContact[4u * i + 1u].xyz;
  var barred = nearest;
  var barredSq = bestSq;
  var hasBarred = false;
  // The nearest surface that faces the other way from the nearest of all (see BODY_OPPOSED).
  var opposite = nearest;
  var hasOpposite = false;
  var oppositeSq = 0.0;
  var stack: array<u32, ${STACK_SIZE}>;
  var gaps: array<f32, ${STACK_SIZE}>;
  var top = 1u;
  stack[0] = 0u;
  gaps[0] = gapTo(0u, p);
  while (top > 0u) {
    top--;
    let id = stack[top];
    let gap = gaps[top];
    let nearLimit = near + marginOf(id);
    let restLimit = resting + marginOf(id);
    let inNear = gap <= bestSq * (1.0 + 1e-5) + 1e-12 && gap <= nearLimit * nearLimit * (1.0 + 1e-5) + 1e-12;
    let inRest = gap <= restLimit * restLimit * (1.0 + 1e-5) + 1e-12;
    // Written so that a point that is not a number (a diverged cloth) is pruned at the root.
    if (!(inNear || inRest)) { continue; }
    let first = bodyNodes[id].link & 0xffffffu;
    let count = bodyNodes[id].link >> 24u;
    if (count == 0u) {
      if (top + 2u <= ${STACK_SIZE}u) {
        // The nearer child goes on top: it usually holds the closest triangle, which prunes the other.
        let nearGap = gapTo(first, p);
        let farGap = gapTo(first + 1u, p);
        let swap = farGap < nearGap;
        stack[top] = select(first + 1u, first, swap);
        gaps[top] = select(farGap, nearGap, swap);
        stack[top + 1u] = select(first, first + 1u, swap);
        gaps[top + 1u] = select(nearGap, farGap, swap);
        top += 2u;
      }
      continue;
    }
    for (var t = first; t < first + count; t++) {
      let face = bodyFaces[t];
      let a0 = bodyFrom[face.x].xyz; let da = bodyTo[face.x].xyz - a0;
      let b0 = bodyFrom[face.y].xyz; let db = bodyTo[face.y].xyz - b0;
      let c0 = bodyFrom[face.z].xyz; let dc = bodyTo[face.z].xyz - c0;
      let a = a0 + at * da;
      let b = b0 + at * db;
      let c = c0 + at * dc;
      let hit = closestOnTriangle(a, b, c, p);
      let rel = p - hit.point;
      let distanceSq = dot(rel, rel);
      let distance = sqrt(distanceSq);
      let n = cross(b - a, c - a);
      let area = length(n);
      let along = dot(n, rel);
      var facing = 0.0;
      if (area > 0.0) {
        facing = 1.0;
        if (distance > 1e-7) { facing = abs(along) / (area * distance); }
      }
      var side = rel / max(distance, 1e-20);
      var signed = 0.0;
      if (distance > 1e-7) {
        if (along < 0.0) { side = -side; }
        signed = select(distance, -distance, along < 0.0);
      } else if (area > 0.0) {
        side = n / area;
      } else {
        side = vec3f(0.0, 1.0, 0.0);
      }
      // Margins are read from the newer pose: a margin changed while the collider stands still is only written there.
      let marginA = vec3f(bodyFrom[face.x].w, bodyFrom[face.y].w, bodyFrom[face.z].w);
      let marginB = vec3f(bodyTo[face.x].w, bodyTo[face.y].w, bodyTo[face.z].w);
      let offset = dot(hit.bary, select(marginB, marginA, params.bodyOn > 1.5));
      let candidate = Candidate(hit.point, side, span * (hit.bary.x * da + hit.bary.y * db + hit.bary.z * dc), signed, offset);
      if (remembered && signed < 0.0 && dot(side, before) < 0.0) {
        if (distanceSq < barredSq && distance - offset < near) {
          barredSq = distanceSq;
          barred = candidate;
          hasBarred = true;
        }
        continue;
      }
      let close = distance - offset <= resting;
      if (close && along > 0.0 && facing > ${RESTING_FACING} && distanceSq < restingSq) {
        restingSq = distanceSq;
        rests = true;
        rested = candidate;
      }
      let tolerance = 1e-5 * bestSq + 1e-12;
      let wins = (distanceSq < bestSq - tolerance || (found && distanceSq <= bestSq + tolerance && facing > bestFacing))
        && distance - offset < near;
      if (wins) {
        // The surface this one takes over from may be the other side of a gap the point is in.
        if (found && nearestClose && opposes(nearest, candidate)
            && (!hasOpposite || !opposes(opposite, candidate) || bestSq < oppositeSq)) {
          opposite = nearest;
          oppositeSq = bestSq;
          hasOpposite = true;
        } else if (hasOpposite && !opposes(opposite, candidate)) {
          hasOpposite = false;
        }
        found = true;
        bestSq = distanceSq;
        bestFacing = facing;
        nearest = candidate;
        nearestClose = close;
      } else if (close && found && opposes(candidate, nearest) && (!hasOpposite || distanceSq < oppositeSq)) {
        opposite = candidate;
        oppositeSq = distanceSq;
        hasOpposite = true;
      }
    }
  }
  var chosen = nearest;
  if (rests) { chosen = rested; }
  if (!found && !rests && hasBarred) {
    chosen = barred;
    found = true;
  }
  var other = opposite;
  var pinched = hasOpposite && opposes(opposite, chosen);
  if (rests && found && opposes(rested, nearest)) {
    other = nearest;
    pinched = true;
  }
  var margin = chosen.margin;
  if (pinched) {
    // Between two surfaces (see BODY_OPPOSED): the wider margin gives way, and the surface the
    // point is deeper into is its contact.
    let width = chosen.signed + other.signed;
    let limit = max(width / 2.0, min(chosen.margin, other.margin));
    let mine = min(chosen.margin, max(limit, width - other.margin));
    let theirs = min(other.margin, max(limit, width - chosen.margin));
    margin = mine;
    if (theirs - other.signed > mine - chosen.signed) {
      chosen = other;
      margin = theirs;
    }
  }
  // The closest point is carried along with the collider to the end of the substep (see queryBody).
  let point = chosen.point + chosen.motion + margin * chosen.normal;
  let normal = chosen.normal;
  let motion = chosen.motion;
  var flag = 0.0;
  if (found || rests) { flag = 1.0; }
  bodyContact[4u * i] = vec4f(point, flag);
  bodyContact[4u * i + 1u] = vec4f(normal, 0.0);
  bodyContact[4u * i + 2u] = vec4f(motion, 0.0);
}
`;

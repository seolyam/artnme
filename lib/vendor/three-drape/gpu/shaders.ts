/**
 * WGSL for the NeDO step. One compute pipeline per stage; every stage binds the shared `Params`
 * uniform at binding 0 and at most seven storage buffers, so the default WebGPU limit of eight
 * storage buffers per stage is enough.
 *
 * WGSL has no float atomics, so where the CUDA kernels scatter (atomic_add) this code gathers:
 * element gradients are written per face / hinge and each vertex then sums its incident elements.
 */

import { BODY_START_GAP } from '../body';
import { DIVERGENCE_GUARD, MIN_LOG_SCALE } from '../types';

export const WORKGROUP = 64;
export const STAT_PARTS = 256;
export const POOL_BINS = 64;
export const PARAMS_BYTES = 192 + 8 * 32;

export const PARAMS = /* wgsl */ `
struct Collider {
  a: vec4f,       // sphere: centre.xyz, radius   | plane: normal.xyz, offset
  motion: vec4f,  // motion.xyz during this substep, w = kind (0 none, 1 sphere, 2 plane)
}
struct Params {
  gravity: vec4f, // xyz, w = velocity smoothing
  wind: vec4f,    // xyz, w = drag coefficient
  dt: f32, damping: f32, density: f32, mu: f32,
  bulk: f32, slope: f32, bendStiffness: f32, friction: f32,
  contactRadius: f32, contactStiffness: f32, frictionEpsilon: f32, freeCount: f32,
  clothRadius: f32, clothStiffness: f32, radiusFloor: f32, truncation: f32, // radiusFloor, queryRadius: the least and the largest query radius of a vertex
  queryRadius: f32, cell: f32, reach: f32, rings: f32, // cell: 1 / cell size of the contact grids; reach: see queryShader
  // Mesh colliders: the substep covers [bodyStart, bodyEnd] of the way between the two uploaded poses.
  bodyStart: f32, bodyEnd: f32, bodyReach: f32, bodyOn: f32,
  fallStep: f32, stick: f32, maxLogScale: f32, triangles: f32, // fallStep: |g| dt² with the adaptive start, else 0; stick: 1 with frictionStick; maxLogScale: see stepScaleCap; triangles: 1 with triangleContact
  vertexCount: u32, faceCount: u32, hingeCount: u32, colliderCount: u32,
  vfOffsets: u32, vhOffsets: u32, nbOffsets: u32, vfList: u32,
  vhList: u32, nbList: u32, contact: u32, rowCapacity: u32, // cloth-cloth contact: on, slots per row of the pair scratch
  colliders: array<Collider, 8>,
}
@group(0) @binding(0) var<uniform> params: Params;
const TINY = 1.1754944e-38;
const GUARD_BIG = 1e30; // stands for a gradient rms that is not known or not finite
`;

export const ELEMENTS = /* wgsl */ `
struct Face { idx: vec4u, dm: vec4f, area: vec4f }
struct Hinge { idx: vec4u, len: vec4f }
`;

const TOUCH = /* wgsl */ `
/** Penalty and friction gradient of a point against the contact plane through \`point\`. */
fn touch(x: vec3f, current: vec3f, point: vec3f, normal: vec3f, motion: vec3f, carried: vec3f) -> vec3f {
  let gap = dot(x - point, normal);
  let penetration = max(params.contactRadius - gap, 0.0);
  let load = params.contactStiffness * (penetration / params.contactRadius) * penetration;
  if (!(load > 0.0)) { return vec3f(0.0); }
  var total = -load * normal;
  let relative = x - current - motion + carried; // carried: the slide from the substeps before (frictionStick)
  let tangent = relative - dot(relative, normal) * normal;
  let slip = length(tangent);
  let frictionLoad = params.friction * load;
  let ratio = min(slip / params.frictionEpsilon, 1.0);
  var derivative = frictionLoad;
  if (slip < params.frictionEpsilon) { derivative = frictionLoad * ratio * (2.0 - ratio); }
  if (slip > 0.0) { total += derivative * (tangent / slip); }
  return total;
}
`;

export const prepareShader = PARAMS + ELEMENTS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> pos: array<vec4f>;
@group(0) @binding(2) var<storage, read> vel: array<vec4f>; // w: the velocity before it, along gravity
@group(0) @binding(3) var<storage, read> vstatic: array<vec4f>;
@group(0) @binding(4) var<storage, read> adj: array<u32>;
@group(0) @binding(5) var<storage, read> faces: array<Face>;
@group(0) @binding(6) var<storage, read_write> inertial: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> proposed: array<vec4f>;
// Per vertex, then per face (its centre): point + hit flag, normal, motion, carried slide (vertices only).
// Written here: with the slide, which of these planes lifted the vertex's target (for the finish stage).
@group(0) @binding(8) var<storage, read_write> body: array<vec4f>;

/** A vertex's inertial target without the wind, out of the mesh collider. */
fn plainGoal(v: u32) -> vec3f {
  let pin = vstatic[2u * v];
  if (pin.w > 0.5) { return pin.xyz; }
  var goal = pos[v].xyz + params.dt * params.damping * vel[v].xyz;
  let hit = body[4u * v];
  if (hit.w > 0.5) {
    let normal = body[4u * v + 1u].xyz;
    goal += max(${BODY_START_GAP} * params.contactRadius - dot(goal - hit.xyz, normal), 0.0) * normal;
  }
  return goal;
}

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount) { return; }
  let pin = vstatic[2u * i];
  var goal = pos[i].xyz + params.dt * params.damping * vel[i].xyz;
  let drag = params.wind.w;
  if (drag != 0.0) { // in still air the cloth's own motion is the relative wind
    var force = vec3f(0.0);
    var carried = 0.0; // drag coefficient of the area this vertex carries
    let begin = adj[params.vfOffsets + i];
    let end = adj[params.vfOffsets + i + 1u];
    for (var e = begin; e < end; e++) {
      let f = faces[adj[params.vfList + e] >> 2u].idx;
      let p0 = pos[f.x].xyz;
      let n = cross(pos[f.y].xyz - p0, pos[f.z].xyz - p0);
      let twiceArea = length(n);
      if (twiceArea > 1e-12) {
        let relative = params.wind.xyz - (vel[f.x].xyz + vel[f.y].xyz + vel[f.z].xyz) / 3.0;
        force += (drag * 0.5 * dot(n, relative) / twiceArea / 3.0) * n;
        carried += drag * 0.5 * twiceArea / 3.0;
      }
    }
    // The force is taken at the old velocity; the divisor keeps it from reversing the motion it opposes.
    let mass = vstatic[2u * i + 1u].x * params.density;
    goal += params.dt * params.dt * force / (mass + params.dt * carried);
  }
  if (pin.w > 0.5) { goal = pin.xyz; }
  var lifted = 0.0; // 1 if the vertex's own contact lifted it, plus twice (1 + the triangle that did)
  // Targets inside a mesh collider are moved out of it (see BODY_START_GAP in src/body.ts).
  if (params.bodyOn > 0.5 && params.contactStiffness != 0.0 && pin.w < 0.5) {
    let hit = body[4u * i];
    if (hit.w > 0.5) {
      let normal = body[4u * i + 1u].xyz;
      let lack = ${BODY_START_GAP} * params.contactRadius - dot(goal - hit.xyz, normal);
      if (lack > 0.0) {
        goal += lack * normal;
        lifted = 1.0;
      }
    }
    // And so are triangles whose centre would start inside it: this corner moves by what the
    // deepest of its triangles lacks. The other two corners are taken without the wind.
    var most = 0.0;
    var lift = vec3f(0.0);
    var deepest = 0u;
    let begin = adj[params.vfOffsets + i];
    let end = adj[params.vfOffsets + i + 1u];
    for (var e = begin; e < end; e++) {
      let f = adj[params.vfList + e] >> 2u;
      let plane = body[4u * (params.vertexCount + f)];
      if (plane.w < 0.5) { continue; }
      let normal = body[4u * (params.vertexCount + f) + 1u].xyz;
      let idx = faces[f].idx;
      var centre = vec3f(0.0);
      for (var c = 0u; c < 3u; c++) {
        if (idx[c] == i) { centre += goal; } else { centre += plainGoal(idx[c]); }
      }
      let lack = ${BODY_START_GAP} * params.contactRadius - dot(centre / 3.0 - plane.xyz, normal);
      if (lack > most) {
        most = lack;
        lift = lack * normal;
        deepest = f + 1u;
      }
    }
    goal += lift;
    lifted += 2.0 * f32(deepest);
  }
  body[4u * i + 3u].w = lifted;
  inertial[i] = vec4f(goal, 0.0);
  // The adaptive start: as far along gravity as the vertex gained speed that way in the last substep.
  var first = goal;
  let pull = length(params.gravity.xyz);
  if (params.fallStep > 0.0 && pull > 0.0 && pin.w < 0.5) {
    let down = params.gravity.xyz / pull;
    first += clamp((dot(vel[i].xyz, down) - vel[i].w) * params.dt, 0.0, params.fallStep) * down;
  }
  proposed[i] = vec4f(first, 0.0); // the truncate stage turns this into the first candidate
}
`;

/**
 * Per-face membrane gradients (2 vec4 each), per-hinge bending gradients (4 vec4 each), then per
 * face the gradient of its centre's contact with the mesh collider (1 vec4, shared by its corners).
 */
export const elementShader = PARAMS + ELEMENTS + TOUCH + /* wgsl */ `
@group(0) @binding(1) var<storage, read> cand: array<vec4f>;
@group(0) @binding(2) var<storage, read> faces: array<Face>;
@group(0) @binding(3) var<storage, read> hinges: array<Hinge>;
@group(0) @binding(4) var<storage, read_write> elem: array<vec4f>;
@group(0) @binding(5) var<storage, read> pos: array<vec4f>;
@group(0) @binding(6) var<storage, read> body: array<vec4f>; // per vertex, then per face: point + hit flag, normal, motion

fn normalDerivative(n: vec3f, len: f32, g: vec3f) -> vec3f {
  return (g - n * dot(n, g)) / len;
}

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx < params.faceCount) {
    let face = faces[idx];
    let xi = cand[face.idx.x].xyz;
    let a = cand[face.idx.y].xyz - xi;
    let b = cand[face.idx.z].xyz - xi;
    let dm = face.dm; // 00, 01, 10, 11
    let f0 = a * dm.x + b * dm.z;
    let f1 = a * dm.y + b * dm.w;
    let c = cross(f0, f1);
    let determinant = dot(c, c);
    let ratio = sqrt(max(determinant, 1e-20));
    var derivative = (params.bulk * (ratio - 1.0) - params.mu) / (2.0 * ratio);
    if (determinant < 1e-20) { derivative = params.slope; }
    let area = face.area.x;
    let p0 = area * (params.mu * f0 + 2.0 * derivative * cross(f1, c));
    let p1 = area * (params.mu * f1 + 2.0 * derivative * cross(c, f0));
    elem[2u * idx] = vec4f(p0 * dm.x + p1 * dm.y, 0.0);
    elem[2u * idx + 1u] = vec4f(p0 * dm.z + p1 * dm.w, 0.0);
    var contact = vec3f(0.0);
    let row = 4u * (params.vertexCount + idx);
    if (params.bodyOn > 0.5 && params.contactStiffness != 0.0 && body[row].w > 0.5) {
      let centre = xi + (a + b) / 3.0;
      let current = (pos[face.idx.x].xyz + pos[face.idx.y].xyz + pos[face.idx.z].xyz) / 3.0;
      contact = touch(centre, current, body[row].xyz, body[row + 1u].xyz, body[row + 2u].xyz, vec3f(0.0));
    }
    elem[2u * params.faceCount + 4u * params.hingeCount + idx] = vec4f(contact, 0.0);
  }
  if (idx < params.hingeCount) {
    let hinge = hinges[idx];
    let x0 = cand[hinge.idx.x].xyz;
    let x1 = cand[hinge.idx.y].xyz;
    let x2 = cand[hinge.idx.z].xyz;
    let x3 = cand[hinge.idx.w].xyz;
    let a = x2 - x0; let b = x3 - x0; let c = x3 - x1; let d = x2 - x1;
    let first = cross(a, b);
    let second = cross(c, d);
    let edge = x3 - x2;
    let al = length(first); let bl = length(second); let el = length(edge);
    var gi = vec3f(0.0); var gj = vec3f(0.0); var gk = vec3f(0.0); var gl = vec3f(0.0);
    if (al >= 1e-6 && bl >= 1e-6 && el >= 1e-6) {
      let n1 = first / al; let n2 = second / bl; let tangent = edge / el;
      let nn = cross(n1, n2);
      let cosine = dot(n1, n2);
      let sine = dot(tangent, nn);
      let angle = atan2(sine, cosine);
      let weight = params.bendStiffness * hinge.len.x;
      let s = weight * angle / (cosine * cosine + sine * sine);
      let dc = -sine * s;
      let ds = cosine * s;
      let g1 = normalDerivative(n1, al, dc * n2 + ds * cross(n2, tangent));
      let g2 = normalDerivative(n2, bl, dc * n1 + ds * cross(tangent, n1));
      let ge = normalDerivative(tangent, el, ds * nn);
      let ga = cross(b, g1); let gb = cross(g1, a); let gc = cross(d, g2); let gd = cross(g2, c);
      gi = -ga - gb; gj = -gc - gd; gk = ga + gd - ge; gl = gb + gc + ge;
    }
    let base = 2u * params.faceCount + 4u * idx;
    elem[base] = vec4f(gi, 0.0);
    elem[base + 1u] = vec4f(gj, 0.0);
    elem[base + 2u] = vec4f(gk, 0.0);
    elem[base + 3u] = vec4f(gl, 0.0);
  }
}
`;

/** Inertia + gravity + collider contact and friction + gathered elasticity; pinned rows are zeroed. */
export const gradientShader = PARAMS + TOUCH + /* wgsl */ `
@group(0) @binding(1) var<storage, read> cand: array<vec4f>;
@group(0) @binding(2) var<storage, read> inertial: array<vec4f>;
@group(0) @binding(3) var<storage, read> pos: array<vec4f>;
@group(0) @binding(4) var<storage, read> vstatic: array<vec4f>;
@group(0) @binding(5) var<storage, read> adj: array<u32>;
@group(0) @binding(6) var<storage, read> elem: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> raw: array<vec4f>;
@group(0) @binding(8) var<storage, read> body: array<vec4f>; // per vertex: point + hit flag, normal, motion

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount) { return; }
  if (vstatic[2u * i].w > 0.5) {
    raw[i] = vec4f(0.0);
    return;
  }
  let x = cand[i].xyz;
  let current = pos[i].xyz;
  let mass = vstatic[2u * i + 1u].x * params.density;
  var total = mass * (x - inertial[i].xyz) / (params.dt * params.dt) - mass * params.gravity.xyz;
  let carried = params.stick * body[4u * i + 3u].xyz;

  if (params.contactStiffness != 0.0) {
    for (var c = 0u; c < params.colliderCount; c++) {
      let collider = params.colliders[c];
      let kind = collider.motion.w;
      if (kind < 0.5) { continue; }
      var normal = collider.a.xyz;
      var point = current - (dot(normal, current) - collider.a.w) * normal;
      if (kind < 1.5) {
        let offset = current - collider.a.xyz;
        let len = length(offset);
        normal = vec3f(0.0, 1.0, 0.0);
        if (len > 1e-9) { normal = offset / len; }
        point = collider.a.xyz + collider.a.w * normal;
      }
      total += touch(x, current, point, normal, collider.motion.xyz, carried);
    }
    if (params.bodyOn > 0.5) {
      let hit = body[4u * i];
      if (hit.w > 0.5) { total += touch(x, current, hit.xyz, body[4u * i + 1u].xyz, body[4u * i + 2u].xyz, carried); }
    }
  }

  let faceBegin = adj[params.vfOffsets + i];
  let faceEnd = adj[params.vfOffsets + i + 1u];
  for (var e = faceBegin; e < faceEnd; e++) {
    let entry = adj[params.vfList + e];
    let f = entry >> 2u;
    let corner = entry & 3u;
    let g1 = elem[2u * f].xyz;
    let g2 = elem[2u * f + 1u].xyz;
    if (corner == 0u) { total -= g1 + g2; } else if (corner == 1u) { total += g1; } else { total += g2; }
    total += elem[2u * params.faceCount + 4u * params.hingeCount + f].xyz / 3.0; // the centre's contact (see elementShader)
  }
  let hingeBegin = adj[params.vhOffsets + i];
  let hingeEnd = adj[params.vhOffsets + i + 1u];
  for (var e = hingeBegin; e < hingeEnd; e++) {
    total += elem[2u * params.faceCount + adj[params.vhList + e]].xyz;
  }
  raw[i] = vec4f(total, 0.0);
}
`;

/** Stage 1 of the gradient RMS: ${STAT_PARTS} strided partial peaks and scaled square sums. */
export const reduceShader = PARAMS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> raw: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> stat: array<vec4f>;

@compute @workgroup_size(${STAT_PARTS})
fn main(@builtin(local_invocation_id) lid: vec3u) {
  var peak = 0.0;
  for (var i = lid.x; i < params.vertexCount; i += ${STAT_PARTS}u) {
    let g = abs(raw[i].xyz);
    peak = max(peak, max(g.x, max(g.y, g.z)));
    if (!(g.x + g.y + g.z < GUARD_BIG)) { peak = GUARD_BIG; } // not finite: the rms stage reports it
  }
  var safe = 1.0;
  if (peak > 0.0) { safe = peak; }
  var squares = 0.0;
  for (var i = lid.x; i < params.vertexCount; i += ${STAT_PARTS}u) {
    let g = raw[i].xyz / safe;
    squares += dot(g, g);
  }
  stat[lid.x] = vec4f(peak, squares, 0.0, 0.0);
}
`;

/**
 * Stage 2: combine the partials into free_rms (see nedo/nn/network.py). glob[0].x = rms,
 * glob[1].xyz = log scale, glob[2].x = smallest rms of this substep's earlier iterations.
 */
export const rmsShader = PARAMS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> stat: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> glob: array<vec4f>;

@compute @workgroup_size(1)
fn main() {
  glob[2].x = min(glob[2].x, glob[0].x);
  var peak = 0.0;
  for (var p = 0u; p < ${STAT_PARTS}u; p++) { peak = max(peak, stat[p].x); }
  var safe = 1.0;
  if (peak > 0.0) { safe = peak; }
  var meanSquare = 0.0;
  for (var p = 0u; p < ${STAT_PARTS}u; p++) {
    let ratio = stat[p].x / safe;
    meanSquare += stat[p].y * ratio * ratio;
  }
  meanSquare /= max(3.0 * params.freeCount, 1.0);
  var rms = max(peak * sqrt(max(meanSquare, TINY)), TINY);
  if (!(rms < GUARD_BIG) || peak >= GUARD_BIG) { rms = GUARD_BIG; }
  glob[0].x = rms;
}
`;

/*
 * Divergence guard (see DIVERGENCE_GUARD in src/types.ts). \`begin\` runs once per substep: if the
 * last substep was rejected the optimizer's step scale starts over, then the rms records are cleared.
 * \`keep\` runs after every rms: it saves the candidate with the smallest gradient so far.
 */
export const HEALTHY = /* wgsl */ `
fn healthy(last: f32, earlier: f32) -> bool { return last <= ${DIVERGENCE_GUARD} * min(earlier, last); }
`;

export const beginShader = PARAMS + HEALTHY + /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> glob: array<vec4f>;

@compute @workgroup_size(1)
fn main() {
  if (!healthy(glob[0].x, glob[2].x)) { glob[1] = vec4f(vec3f(glob[2].y + 0.0 * params.dt), 0.0); }
  glob[0].x = GUARD_BIG;
  glob[2].x = GUARD_BIG;
}
`;

export const keepShader = PARAMS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> glob: array<vec4f>;
@group(0) @binding(2) var<storage, read> cand: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> best: array<vec4f>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount) { return; }
  if (glob[0].x < glob[2].x) { best[i] = cand[i]; }
}
`;

/** Offsets into the two weight buffers: `vecs` in vec4 units, `mats` in mat4x4 units. */
export interface WeightOffsets {
  /** The network's width in vec4 units (24 for the pretrained, 96-wide network). */
  quads: number;
  vecs: {
    w1: number; b1: number; b2: number; n1g: number; n1b: number; bp: number; n2g: number; n2b: number;
    b3: number; b4: number; ong: number; onb: number; bd1: number; d2: number; bd2: number;
    bs1: number; s2: number; bs2: number;
  };
  mats: { w2: number; p: number; w3: number; w4: number; d1: number; s1: number };
}

/*
 * The network runs as one dispatch per layer instead of one big per-vertex shader. Activations are
 * `quads` vec4 per vertex (24 for the pretrained network, 96 wide) and live in storage buffers; dense weights are stored as 4x4 blocks
 * so a layer is `y[m] += block[m][k] * x[k]`. Each invocation of a dense layer works on a tile of
 * vertices, loading every weight block once for all of them (see DENSE_TILE). On Apple GPUs this
 * was about four times faster than a per-vertex loop over weight rows.
 */
/**
 * Element types of the network's activation buffers (`Act`) and dense weight blocks (`Block`).
 * With `half` they are float16 (needs the shader-f16 feature): half the bytes to move through the
 * dense layers, which is what limits them. Sums, biases, normalisation and activation functions
 * stay in float32; only the 4x4 block products are computed in half precision.
 */
const network = (half: boolean) => (half ? 'enable f16;\n' : '') + PARAMS + /* wgsl */ `
alias Act = ${half ? 'vec4<f16>' : 'vec4f'};
alias Block = ${half ? 'mat4x4<f16>' : 'mat4x4f'};
`;

const ACTIVATIONS = /* wgsl */ `
fn safeTanh(v: vec3f) -> vec3f { return tanh(clamp(v, vec3f(-20.0), vec3f(20.0))); }
fn softClip(v: vec3f) -> vec3f { return 10.0 * safeTanh(v * 0.1); }
fn silu(v: vec4f) -> vec4f { return v / (1.0 + exp(-v)); }
fn gelu(v: vec4f) -> vec4f {
  // erf via Abramowitz & Stegun 7.1.26 (|error| < 1.5e-7)
  let z = v * 0.70710678;
  let a = abs(z);
  let t = 1.0 / (1.0 + 0.3275911 * a);
  let poly = ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return 0.5 * v * (1.0 + sign(z) * (1.0 - poly * exp(-a * a)));
}
`;

/** Features -> first encoder layer (9 -> width, SiLU). */
export const encodeShader = (o: WeightOffsets, half: boolean) => network(half) + ACTIVATIONS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> raw: array<vec4f>;
@group(0) @binding(2) var<storage, read> lastGradient: array<vec4f>;
@group(0) @binding(3) var<storage, read> lastUpdate: array<vec4f>;
@group(0) @binding(4) var<storage, read> glob: array<vec4f>;
@group(0) @binding(5) var<storage, read> vecs: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> y: array<Act>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount) { return; }
  let rms = glob[0].x;
  let updateScale = max(exp(glob[1].xyz), vec3f(TINY));
  let g = softClip(raw[i].xyz / rms);
  let lg = softClip(lastGradient[i].xyz / rms);
  let lu = softClip(lastUpdate[i].xyz / updateScale);
  let f0 = vec4f(g, lg.x);
  let f1 = vec4f(lg.yz, lu.xy);
  let f2 = vec4f(lu.z, 0.0, 0.0, 0.0);
  for (var m = 0u; m < ${o.quads}u; m++) {
    var acc = vecs[${o.vecs.b1}u + m];
    for (var c = 0u; c < 4u; c++) {
      let row = ${o.vecs.w1}u + (4u * m + c) * 3u;
      acc[c] += dot(vecs[row], f0) + dot(vecs[row + 1u], f1) + dot(vecs[row + 2u], f2);
    }
    y[i * ${o.quads}u + m] = Act(silu(acc));
  }
}
`;

export interface DenseLayer {
  /** Input and output widths in vec4 units. */
  inQuads: number;
  outQuads: number;
  mat: number;
  bias: number;
  activation: 'none' | 'silu' | 'gelu';
  /** Add a same-shaped residual buffer (binding 5) after the bias. */
  residual: boolean;
  /** Activations and weights are float16. */
  half: boolean;
}

/**
 * A dense layer invocation computes DENSE_OUTPUTS output vec4s for a tile of DENSE_TILE vertices,
 * loading each input vec4 and weight block once. Both numbers are tuned by measurement on an Apple
 * GPU, where the result is far from monotonic: with float16, 4 x 2 took 15.2 ms per substep for
 * 4 225 vertices, 4 x 1 22.0, 4 x 4 about 20, 2 x 2 21, 8 x 2 22.
 */
export const DENSE_TILE = 4;
export const DENSE_OUTPUTS = 2;

/**
 * y = act(W x + b) [+ residual]; dispatch (ceil(vertices / DENSE_TILE / 16), ceil(outQuads /
 * DENSE_OUTPUTS / 4)). Block products run in the activations' precision and are summed in float32:
 * summing in float16 as well was 7% faster but ten times less accurate.
 */
export const denseShader = (layer: DenseLayer) => {
  const outputs = Array.from({ length: DENSE_OUTPUTS }, (_, q) => q);
  const tile = Array.from({ length: DENSE_TILE }, (_, b) => b);
  return network(layer.half) + ACTIVATIONS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> x: array<Act>;
@group(0) @binding(2) var<storage, read> mats: array<Block>;
@group(0) @binding(3) var<storage, read> vecs: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> y: array<Act>;
${layer.residual ? '@group(0) @binding(5) var<storage, read> residual: array<Act>;' : ''}

@compute @workgroup_size(16, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x * ${tile.length}u;
  let m = gid.y * ${DENSE_OUTPUTS}u;
  if (i >= params.vertexCount || m >= ${layer.outQuads}u) { return; }
  ${outputs.map((q) => tile.map((b) => `var a${q}_${b} = vec4f(0.0);`).join(' ')).join('\n  ')}
  let row = ${layer.mat}u + m * ${layer.inQuads}u;
  let base = i * ${layer.inQuads}u;
  for (var k = 0u; k < ${layer.inQuads}u; k++) {
    ${tile.map((b) => `let x${b} = x[base + ${b * layer.inQuads}u + k];`).join('\n    ')}
    ${outputs.map((q) => `let block${q} = mats[row + ${q * layer.inQuads}u + k];
    ${tile.map((b) => `a${q}_${b} += vec4f(block${q} * x${b});`).join(' ')}`).join('\n    ')}
  }
  let out = i * ${layer.outQuads}u + m;
  ${outputs.map((q) => `let bias${q} = vecs[${layer.bias}u + m + ${q}u];\n  ` + tile.map((b) => {
    const sum = `a${q}_${b} + bias${q}`;
    const at = `out + ${b * layer.outQuads + q}u`;
    return `y[${at}] = Act(${layer.activation === 'none' ? sum : `${layer.activation}(${sum})`}${layer.residual ? ` + vec4f(residual[${at}])` : ''});`;
  }).join('\n  ')).join('\n  ')}
}
`;
};

/** LayerNorm over each vertex's features (`quads` vec4). */
export const normShader = (gamma: number, beta: number, half: boolean, quads: number) => network(half) + /* wgsl */ `
@group(0) @binding(1) var<storage, read> x: array<Act>;
@group(0) @binding(2) var<storage, read> vecs: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> y: array<Act>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount) { return; }
  var sum = vec4f(0.0);
  for (var k = 0u; k < ${quads}u; k++) { sum += vec4f(x[i * ${quads}u + k]); }
  let mean = dot(sum, vec4f(1.0)) / ${4 * quads}.0;
  var squares = vec4f(0.0);
  for (var k = 0u; k < ${quads}u; k++) {
    let d = vec4f(x[i * ${quads}u + k]) - mean;
    squares += d * d;
  }
  let inv = inverseSqrt(dot(squares, vec4f(1.0)) / ${4 * quads}.0 + 1e-5);
  for (var k = 0u; k < ${quads}u; k++) {
    y[i * ${quads}u + k] = Act((vec4f(x[i * ${quads}u + k]) - mean) * inv * vecs[${gamma}u + k] + vecs[${beta}u + k]);
  }
}
`;

/** Mean of the neighbours' features (self-loop included); dispatch (ceil(n / 64), quads). */
export const gatherShader = (half: boolean, quads: number) => network(half) + /* wgsl */ `
@group(0) @binding(1) var<storage, read> x: array<Act>;
@group(0) @binding(2) var<storage, read> adj: array<u32>;
@group(0) @binding(3) var<storage, read_write> y: array<Act>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let k = gid.y;
  if (i >= params.vertexCount) { return; }
  let begin = adj[params.nbOffsets + i];
  let end = adj[params.nbOffsets + i + 1u];
  var sum = vec4f(0.0);
  for (var e = begin; e < end; e++) { sum += vec4f(x[adj[params.nbList + e] * ${quads}u + k]); }
  y[i * ${quads}u + k] = Act(sum / f32(max(end - begin, 1u)));
}
`;

/** Direction head output layer: tanh(D2 x + b). */
export const directionShader = (o: WeightOffsets, half: boolean) => network(half) + ACTIVATIONS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> x: array<Act>;
@group(0) @binding(2) var<storage, read> vecs: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> direction: array<vec4f>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount) { return; }
  var acc = vecs[${o.vecs.bd2}u].xyz;
  for (var k = 0u; k < ${o.quads}u; k++) {
    let xk = vec4f(x[i * ${o.quads}u + k]);
    acc += vec3f(dot(vecs[${o.vecs.d2}u + k], xk), dot(vecs[${o.vecs.d2 + o.quads}u + k], xk), dot(vecs[${o.vecs.d2 + 2 * o.quads}u + k], xk));
  }
  direction[i] = vec4f(safeTanh(acc), 0.0);
}
`;

/** Partial sums of the output features for the global mean pool: bin = vertex % ${POOL_BINS}. Dispatch `quads`. */
export const poolShader = (half: boolean, quads: number) => network(half) + /* wgsl */ `
@group(0) @binding(1) var<storage, read> x: array<Act>;
@group(0) @binding(2) var<storage, read_write> pool: array<vec4f>;

@compute @workgroup_size(${POOL_BINS})
fn main(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {
  var sum = vec4f(0.0);
  for (var i = lid.x; i < params.vertexCount; i += ${POOL_BINS}u) { sum += vec4f(x[i * ${quads}u + wid.x]); }
  pool[lid.x * ${quads}u + wid.x] = sum;
}
`;

/** Scale head, stage 1: finish the mean pool. Writes small[0..quads]. */
export const poolMeanShader = (quads: number) => PARAMS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> pool: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> small: array<vec4f>;

@compute @workgroup_size(${quads})
fn main(@builtin(local_invocation_id) lid: vec3u) {
  var sum = vec4f(0.0);
  for (var bin = 0u; bin < ${POOL_BINS}u; bin++) { sum += pool[bin * ${quads}u + lid.x]; }
  small[lid.x] = sum / f32(params.vertexCount);
}
`;

/** Scale head, stage 2: hidden layer on the pooled features. Reads small[0..quads], writes hidden[0..quads]. */
export const scaleHiddenShader = (o: WeightOffsets, half: boolean) => network(half) + ACTIVATIONS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> small: array<vec4f>;
@group(0) @binding(2) var<storage, read> mats: array<Block>;
@group(0) @binding(3) var<storage, read> vecs: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> hidden: array<vec4f>;

@compute @workgroup_size(${o.quads})
fn main(@builtin(local_invocation_id) lid: vec3u) {
  let m = lid.x;
  // The "0.0 * params.dt" keeps binding 0 in the auto-generated layout; every stage binds Params.
  var acc = vecs[${o.vecs.bs1}u + m] + vec4f(0.0 * params.dt);
  for (var k = 0u; k < ${o.quads}u; k++) { acc += vec4f(mats[${o.mats.s1}u + m * ${o.quads}u + k] * Act(small[k])); }
  hidden[m] = silu(acc);
}
`;

/**
 * Scale head, stage 3: advance the shared log step scale. glob[3].xyz is the scale this
 * iteration's update is made with; glob[1].xyz, which the next iteration starts from, is at most
 * params.maxLogScale.
 */
export const scaleShader = (o: WeightOffsets) => PARAMS + ACTIVATIONS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> hidden: array<vec4f>;
@group(0) @binding(2) var<storage, read> vecs: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> glob: array<vec4f>;

@compute @workgroup_size(1)
fn main() {
  var acc = vecs[${o.vecs.bs2}u].xyz + vec3f(0.0 * params.dt);
  for (var k = 0u; k < ${o.quads}u; k++) {
    let xk = hidden[k];
    acc += vec3f(dot(vecs[${o.vecs.s2}u + k], xk), dot(vecs[${o.vecs.s2 + o.quads}u + k], xk), dot(vecs[${o.vecs.s2 + 2 * o.quads}u + k], xk));
  }
  let controller = 2.0 * safeTanh(acc * 0.5) - 1.0;
  let scale = max(glob[1].xyz + controller, vec3f(${MIN_LOG_SCALE}.0));
  glob[3] = vec4f(scale, 0.0);
  glob[1] = vec4f(min(scale, vec3f(params.maxLogScale)), 0.0);
}
`;

/**
 * proposed = candidate + exp(log scale) * direction (pins snap to their targets); remember the
 * gradient for the optimizer. The truncate stage that follows moves the candidate.
 */
export const applyShader = PARAMS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> direction: array<vec4f>;
@group(0) @binding(2) var<storage, read> glob: array<vec4f>;
@group(0) @binding(3) var<storage, read> vstatic: array<vec4f>;
@group(0) @binding(4) var<storage, read> raw: array<vec4f>;
@group(0) @binding(5) var<storage, read> cand: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> proposed: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> lastGradient: array<vec4f>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount) { return; }
  let pin = vstatic[2u * i];
  var after = cand[i].xyz + exp(glob[3].xyz) * direction[i].xyz;
  if (pin.w > 0.5) { after = pin.xyz; }
  proposed[i] = vec4f(after, 0.0);
  lastGradient[i] = raw[i];
}
`;

/**
 * New velocity (before smoothing) and position. A substep whose last gradient is much larger than
 * its smallest one diverged: it ends at the saved candidate instead.
 */
export const finishShader = PARAMS + HEALTHY + /* wgsl */ `
@group(0) @binding(1) var<storage, read> cand: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> pos: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> vel: array<vec4f>; // bound to the scratch velocity buffer
@group(0) @binding(4) var<storage, read> glob: array<vec4f>;
@group(0) @binding(5) var<storage, read> best: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> body: array<vec4f>; // per vertex: point + hit flag, normal, motion, carried slide

fn finite(v: vec3f) -> bool { return abs(v.x) + abs(v.y) + abs(v.z) < 1e15; }

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount) { return; }
  var x = cand[i].xyz;
  if (!healthy(glob[0].x, glob[2].x) || !finite(x)) { x = best[i].xyz; }
  if (!finite(x)) { x = pos[i].xyz; }
  // What a mesh collider lifted out of itself leaves no faster than the collider moves (LIFTED in src/body.ts).
  var travelled = x - pos[i].xyz;
  if (params.bodyOn > 0.5) {
    let lifted = u32(body[4u * i + 3u].w);
    if ((lifted & 1u) == 1u) {
      let normal = body[4u * i + 1u].xyz;
      travelled -= max(dot(travelled - body[4u * i + 2u].xyz, normal), 0.0) * normal;
    }
    if (lifted > 1u) {
      let row = 4u * (params.vertexCount + (lifted >> 1u) - 1u);
      let normal = body[row + 1u].xyz;
      travelled -= max(dot(travelled - body[row + 2u].xyz, normal), 0.0) * normal;
    }
  }
  // Sticking friction: what a vertex on a collider slid, on top of what it carried, is carried on,
  // up to the length at which friction is at its full strength. Off a collider, nothing.
  var slide = vec3f(0.0);
  if (params.stick > 0.5 && params.contactStiffness != 0.0) {
    let current = pos[i].xyz;
    var touched = false;
    var motion = vec3f(0.0);
    for (var c = 0u; c < params.colliderCount; c++) {
      let collider = params.colliders[c];
      let kind = collider.motion.w;
      if (kind < 0.5) { continue; }
      var normal = collider.a.xyz;
      var point = current - (dot(normal, current) - collider.a.w) * normal;
      if (kind < 1.5) {
        let offset = current - collider.a.xyz;
        let len = length(offset);
        normal = vec3f(0.0, 1.0, 0.0);
        if (len > 1e-9) { normal = offset / len; }
        point = collider.a.xyz + collider.a.w * normal;
      }
      if (dot(x - point, normal) < params.contactRadius) { touched = true; motion = collider.motion.xyz; }
    }
    if (params.bodyOn > 0.5) {
      let hit = body[4u * i];
      if (hit.w > 0.5 && dot(x - hit.xyz, body[4u * i + 1u].xyz) < params.contactRadius) { touched = true; motion = body[4u * i + 2u].xyz; }
    }
    if (touched) {
      slide = x - current - motion + body[4u * i + 3u].xyz;
      let slid = length(slide);
      if (slid > params.frictionEpsilon) { slide *= params.frictionEpsilon / slid; }
    }
  }
  body[4u * i + 3u] = vec4f(slide, 0.0);
  vel[i] = vec4f(travelled / params.dt, 0.0);
  pos[i] = vec4f(x, 0.0);
}
`;

/** Blend each free vertex's velocity toward the mean of its neighbours (self included). */
export const smoothShader = PARAMS + /* wgsl */ `
@group(0) @binding(1) var<storage, read> rawVel: array<vec4f>;
@group(0) @binding(2) var<storage, read> adj: array<u32>;
@group(0) @binding(3) var<storage, read> vstatic: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> vel: array<vec4f>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.vertexCount) { return; }
  var v = rawVel[i].xyz;
  if (params.gravity.w > 0.0 && vstatic[2u * i].w < 0.5) {
    let begin = adj[params.nbOffsets + i];
    let end = adj[params.nbOffsets + i + 1u];
    var mean = vec3f(0.0);
    for (var e = begin; e < end; e++) { mean += rawVel[adj[params.nbList + e]].xyz; }
    mean /= f32(max(end - begin, 1u));
    v += params.gravity.w * (mean - v);
  }
  // w keeps the velocity this one replaces, along gravity (see the adaptive start in prepare).
  let pull = length(params.gravity.xyz);
  var before = 0.0;
  if (pull > 0.0) { before = dot(vel[i].xyz, params.gravity.xyz / pull); }
  vel[i] = vec4f(v, before);
}
`;

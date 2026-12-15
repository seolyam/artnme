/**
 * Reference CPU implementation of the NeDO step. It follows the Python code line for line
 * (nedo/energy/kernels.py, nedo/nn/network.py, nedo/solver/solver.py) and exists to validate the
 * WebGPU solver and to run where WebGPU is missing. It is far too slow for real-time use beyond
 * a few hundred vertices.
 */
import type { ClothModel } from './model';
import type { OptimizerWeights } from './weights';
import { ContactTracker, START_ROUNDS, contactSettings, edgeLengths, stepScaleCap, travelRadius } from './contact';
import { BODY_RESTING, BODY_START_GAP, bodyReach, queryBody, type BodyFrame } from './body';
import { ColliderKind, DIVERGENCE_GUARD, MIN_LOG_SCALE, type ColliderData, type Material, type SolverBackend, type SolverParams } from './types';

const LN_EPS = 1e-5;
const TINY = 1.1754943508222875e-38;

export interface EnergyInputs {
  model: ClothModel;
  params: SolverParams;
  material: Material;
  colliders: ColliderData[];
  /** Positions being optimised. */
  x: Float64Array;
  /** Inertial target x + dt * v (plus external accelerations). */
  inertial: Float64Array;
  /** Positions at the start of the substep. */
  current: Float64Array;
  /** Cloth-cloth contact pairs; omitted when self-contact is off. */
  contacts?: ContactTracker;
  /** Contact planes against mesh colliders, from `bodyContacts`; omitted when there are none. */
  body?: BodyContacts;
  /** The slide each vertex carries over from the substeps before (see `frictionStick`); omitted without it. */
  carried?: Float64Array;
}

/** Per vertex: whether a mesh collider is near, and the contact plane (closest point, normal, the point's motion). */
export interface BodyContacts {
  hit: Uint8Array;
  planes: Float64Array;
  /** The same for the centre of every cloth triangle (see `bodyContacts`); empty without `faces`. */
  faceHit: Uint8Array;
  facePlanes: Float64Array;
}

/**
 * Look up the contact plane against the mesh colliders of every vertex and, given the cloth's
 * `faces`, of the centre of every triangle, from the start-of-substep positions. A collider is
 * rounder than a coarse cloth, and narrower in places than a cloth triangle: with the vertices
 * alone a knee comes through a triangle stretched over it and a hand passes between vertices
 * into a skirt. The centres make it the triangles that collide, at three times the lookups.
 */
export function bodyContacts(frame: BodyFrame, positions: Float64Array, contactRadius: number, faces?: Uint32Array,
                             previous?: BodyContacts): BodyContacts {
  const count = positions.length / 3, faceCount = faces ? faces.length / 3 : 0;
  const contacts: BodyContacts = {
    hit: new Uint8Array(count), planes: new Float64Array(count * 9),
    faceHit: new Uint8Array(faceCount), facePlanes: new Float64Array(faceCount * 9),
  };
  const reach = bodyReach(contactRadius, frame.travel, frame.body.maxMargin);
  // The normal a point's contact had a substep ago (see queryBody).
  const before = (hit: Uint8Array | undefined, planes: Float64Array | undefined, i: number) =>
    hit && planes && hit[i] ? planes.subarray(9 * i + 3, 9 * i + 6) : undefined;
  for (let v = 0; v < count; v++) {
    const found = queryBody(frame, [positions[3 * v], positions[3 * v + 1], positions[3 * v + 2]], reach,
      contacts.planes.subarray(9 * v, 9 * v + 9), true, BODY_RESTING * contactRadius, before(previous?.hit, previous?.planes, v));
    contacts.hit[v] = found ? 1 : 0;
  }
  for (let f = 0; f < faceCount; f++) {
    const i = 3 * faces![3 * f], j = 3 * faces![3 * f + 1], k = 3 * faces![3 * f + 2];
    const centre = [0, 1, 2].map((c) => (positions[i + c] + positions[j + c] + positions[k + c]) / 3);
    const found = queryBody(frame, centre, reach, contacts.facePlanes.subarray(9 * f, 9 * f + 9), true, BODY_RESTING * contactRadius,
      before(previous?.faceHit, previous?.facePlanes, f));
    contacts.faceHit[f] = found ? 1 : 0;
  }
  return contacts;
}

/**
 * Penalty and friction of a point at p, which began the substep at c, against the contact plane
 * at plane[at..at + 5] that moves by m during the substep; h is the slide the point carries over
 * (see `frictionStick`). Adds the gradient to `force` and returns the energy.
 */
function touchPlane(params: SolverParams, friction: number, epsilon: number,
  px: number, py: number, pz: number, cx: number, cy: number, cz: number,
  plane: ArrayLike<number>, at: number, mx: number, my: number, mz: number,
  hx: number, hy: number, hz: number, force: Float64Array) {
  const radius = params.contactRadius;
  const nx = plane[at + 3], ny = plane[at + 4], nz = plane[at + 5];
  const gap = (px - plane[at]) * nx + (py - plane[at + 1]) * ny + (pz - plane[at + 2]) * nz;
  const penetration = Math.max(radius - gap, 0);
  const load = params.contactStiffness * (penetration / radius) * penetration;
  if (!(load > 0)) return 0;
  let energy = load * penetration / 3;
  force[0] -= load * nx; force[1] -= load * ny; force[2] -= load * nz;
  // Friction against the collider's own motion.
  const rx = px - cx - mx + hx, ry = py - cy - my + hy, rz = pz - cz - mz + hz;
  const along = rx * nx + ry * ny + rz * nz;
  const sx = rx - along * nx, sy = ry - along * ny, sz = rz - along * nz;
  const slip = Math.hypot(sx, sy, sz);
  const frictionLoad = friction * load;
  const ratio = Math.min(slip / epsilon, 1);
  let derivative = frictionLoad;
  if (slip < epsilon) {
    energy += frictionLoad * slip * ratio * (1 - ratio / 3);
    derivative = frictionLoad * ratio * (2 - ratio);
  } else {
    energy += frictionLoad * (slip - epsilon / 3);
  }
  if (slip > 0) {
    const s = derivative / slip;
    force[0] += s * sx; force[1] += s * sy; force[2] += s * sz;
  }
  return energy;
}

function stretchCoefficients(material: Material) {
  const mu = material.stretchStiffness;
  const bulk = material.areaStiffness + material.stretchStiffness;
  const slope = (bulk * (1e-10 - 1) - mu) / 2e-10;
  return { mu, bulk, slope };
}

/** Closest point and outward normal of a collider, measured from the start-of-substep position. */
function colliderPlane(c: ColliderData, px: number, py: number, pz: number, out: Float64Array) {
  if (c.kind === ColliderKind.Sphere) {
    let dx = px - c.a[0], dy = py - c.a[1], dz = pz - c.a[2];
    const length = Math.hypot(dx, dy, dz);
    if (length > 1e-9) { dx /= length; dy /= length; dz /= length; } else { dx = 0; dy = 1; dz = 0; }
    out[0] = c.a[0] + c.r * dx; out[1] = c.a[1] + c.r * dy; out[2] = c.a[2] + c.r * dz;
    out[3] = dx; out[4] = dy; out[5] = dz;
  } else {
    const gap = c.a[0] * px + c.a[1] * py + c.a[2] * pz - c.r;
    out[0] = px - gap * c.a[0]; out[1] = py - gap * c.a[1]; out[2] = pz - gap * c.a[2];
    out[3] = c.a[0]; out[4] = c.a[1]; out[5] = c.a[2];
  }
}

/**
 * Incremental potential and its gradient. Returns the energy; writes the gradient into `gradient`
 * when given. Friction uses a lagged normal load, so its gradient is not the exact derivative.
 */
export function evaluateEnergy(input: EnergyInputs, gradient?: Float64Array): number {
  const { model, params, material, colliders, x, inertial, current } = input;
  const { mu, bulk, slope } = stretchCoefficients(material);
  const dt2 = params.dt * params.dt;
  const [gx, gy, gz] = params.gravity;
  const epsilon = params.frictionEps * params.dt;
  const plane = new Float64Array(6), force = new Float64Array(3);
  let energy = 0;
  gradient?.fill(0);

  for (let v = 0; v < model.vertexCount; v++) {
    const o = 3 * v;
    const mass = model.vertexArea[v] * material.density;
    const dx = x[o] - inertial[o], dy = x[o + 1] - inertial[o + 1], dz = x[o + 2] - inertial[o + 2];
    energy += mass * (dx * dx + dy * dy + dz * dz) / (2 * dt2);
    energy -= mass * (gx * x[o] + gy * x[o + 1] + gz * x[o + 2]);
    force[0] = mass * dx / dt2 - mass * gx; force[1] = mass * dy / dt2 - mass * gy; force[2] = mass * dz / dt2 - mass * gz;
    if (params.contactStiffness !== 0) {
      const held = input.carried;
      const hx = held ? held[o] : 0, hy = held ? held[o + 1] : 0, hz = held ? held[o + 2] : 0;
      const touch = (plane: ArrayLike<number>, at: number, mx: number, my: number, mz: number) => {
        energy += touchPlane(params, material.friction, epsilon, x[o], x[o + 1], x[o + 2], current[o], current[o + 1], current[o + 2],
          plane, at, mx, my, mz, hx, hy, hz, force);
      };
      for (const c of colliders) {
        if (c.kind === ColliderKind.None) continue;
        colliderPlane(c, current[o], current[o + 1], current[o + 2], plane);
        touch(plane, 0, c.motion[0], c.motion[1], c.motion[2]);
      }
      const body = input.body;
      if (body?.hit[v]) touch(body.planes, 9 * v, body.planes[9 * v + 6], body.planes[9 * v + 7], body.planes[9 * v + 8]);
    }
    if (gradient) { gradient[o] = force[0]; gradient[o + 1] = force[1]; gradient[o + 2] = force[2]; }
  }

  // Triangle centres against the mesh colliders (see `bodyContacts`); a third of it goes to each corner.
  const touching = input.body;
  if (params.contactStiffness !== 0 && touching?.faceHit.length) {
    for (let f = 0; f < model.faceCount; f++) {
      if (!touching.faceHit[f]) continue;
      const i = 3 * model.faces[3 * f], j = 3 * model.faces[3 * f + 1], k = 3 * model.faces[3 * f + 2];
      const at = 9 * f, planes = touching.facePlanes;
      force.fill(0);
      energy += touchPlane(params, material.friction, epsilon,
        (x[i] + x[j] + x[k]) / 3, (x[i + 1] + x[j + 1] + x[k + 1]) / 3, (x[i + 2] + x[j + 2] + x[k + 2]) / 3,
        (current[i] + current[j] + current[k]) / 3, (current[i + 1] + current[j + 1] + current[k + 1]) / 3, (current[i + 2] + current[j + 2] + current[k + 2]) / 3,
        planes, at, planes[at + 6], planes[at + 7], planes[at + 8], 0, 0, 0, force);
      if (gradient) {
        for (const corner of [i, j, k]) for (let c = 0; c < 3; c++) gradient[corner + c] += force[c] / 3;
      }
    }
  }

  // Membrane stretching.
  const { faces, dmInverse, faceArea } = model;
  for (let f = 0; f < model.faceCount; f++) {
    const i = 3 * faces[3 * f], j = 3 * faces[3 * f + 1], k = 3 * faces[3 * f + 2];
    const ax = x[j] - x[i], ay = x[j + 1] - x[i + 1], az = x[j + 2] - x[i + 2];
    const bx = x[k] - x[i], by = x[k + 1] - x[i + 1], bz = x[k + 2] - x[i + 2];
    const d00 = dmInverse[4 * f], d01 = dmInverse[4 * f + 1], d10 = dmInverse[4 * f + 2], d11 = dmInverse[4 * f + 3];
    const f0x = ax * d00 + bx * d10, f0y = ay * d00 + by * d10, f0z = az * d00 + bz * d10;
    const f1x = ax * d01 + bx * d11, f1y = ay * d01 + by * d11, f1z = az * d01 + bz * d11;
    const cx = f0y * f1z - f0z * f1y, cy = f0z * f1x - f0x * f1z, cz = f0x * f1y - f0y * f1x;
    const determinant = cx * cx + cy * cy + cz * cz;
    const ratio = Math.sqrt(Math.max(determinant, 1e-20));
    const area = faceArea[f];
    const invariant = f0x * f0x + f0y * f0y + f0z * f0z + f1x * f1x + f1y * f1y + f1z * f1z;
    let density = 0.5 * mu * (invariant - 2 * ratio) + 0.5 * bulk * (ratio - 1) * (ratio - 1);
    if (determinant < 1e-20) density += slope * (determinant - 1e-20);
    energy += area * density;
    if (!gradient) continue;
    const derivative = determinant < 1e-20 ? slope : (bulk * (ratio - 1) - mu) / (2 * ratio);
    // p0 = area * (mu f0 + 2 d (f1 x c)),  p1 = area * (mu f1 + 2 d (c x f0))
    const p0x = area * (mu * f0x + 2 * derivative * (f1y * cz - f1z * cy));
    const p0y = area * (mu * f0y + 2 * derivative * (f1z * cx - f1x * cz));
    const p0z = area * (mu * f0z + 2 * derivative * (f1x * cy - f1y * cx));
    const p1x = area * (mu * f1x + 2 * derivative * (cy * f0z - cz * f0y));
    const p1y = area * (mu * f1y + 2 * derivative * (cz * f0x - cx * f0z));
    const p1z = area * (mu * f1z + 2 * derivative * (cx * f0y - cy * f0x));
    const g1x = p0x * d00 + p1x * d01, g1y = p0y * d00 + p1y * d01, g1z = p0z * d00 + p1z * d01;
    const g2x = p0x * d10 + p1x * d11, g2y = p0y * d10 + p1y * d11, g2z = p0z * d10 + p1z * d11;
    gradient[i] -= g1x + g2x; gradient[i + 1] -= g1y + g2y; gradient[i + 2] -= g1z + g2z;
    gradient[j] += g1x; gradient[j + 1] += g1y; gradient[j + 2] += g1z;
    gradient[k] += g2x; gradient[k + 1] += g2y; gradient[k + 2] += g2z;
  }

  // Dihedral bending.
  const hingeGradient = new Float64Array(12);
  for (let h = 0; h < model.hingeCount; h++) {
    const weight = material.bendStiffness * model.hingeLength[h];
    energy += bendingHinge(x, model.hinges, h, weight, gradient ? hingeGradient : undefined);
    if (!gradient) continue;
    for (let c = 0; c < 4; c++) {
      const o = 3 * model.hinges[4 * h + c];
      gradient[o] += hingeGradient[3 * c];
      gradient[o + 1] += hingeGradient[3 * c + 1];
      gradient[o + 2] += hingeGradient[3 * c + 2];
    }
  }

  if (input.contacts && params.selfContactStiffness !== 0) {
    energy += input.contacts.energy(x, current, params.selfContactRadius, params.selfContactStiffness,
      material.friction, epsilon, gradient);
  }
  return energy;
}

type V = [number, number, number];
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const scale = (a: V, s: number): V => [a[0] * s, a[1] * s, a[2] * s];
const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const normalDerivative = (n: V, length: number, g: V): V => scale(sub(g, scale(n, dot(n, g))), 1 / length);

function bendingHinge(x: Float64Array, hinges: Uint32Array, h: number, weight: number, out?: Float64Array): number {
  const at = (c: number): V => {
    const o = 3 * hinges[4 * h + c];
    return [x[o], x[o + 1], x[o + 2]];
  };
  const x0 = at(0), x1 = at(1), x2 = at(2), x3 = at(3);
  const a = sub(x2, x0), b = sub(x3, x0), c = sub(x3, x1), d = sub(x2, x1);
  const first = cross(a, b), second = cross(c, d), edge = sub(x3, x2);
  const al = Math.hypot(...first), bl = Math.hypot(...second), el = Math.hypot(...edge);
  out?.fill(0);
  if (!(al >= 1e-6 && bl >= 1e-6 && el >= 1e-6)) return 0;
  const n1 = scale(first, 1 / al), n2 = scale(second, 1 / bl), tangent = scale(edge, 1 / el);
  const nn = cross(n1, n2);
  const cosine = dot(n1, n2), sine = dot(tangent, nn);
  const angle = Math.atan2(sine, cosine);
  if (out) {
    const s = weight * angle / (cosine * cosine + sine * sine);
    const dc = -sine * s, ds = cosine * s;
    const g1 = normalDerivative(n1, al, add(scale(n2, dc), scale(cross(n2, tangent), ds)));
    const g2 = normalDerivative(n2, bl, add(scale(n1, dc), scale(cross(tangent, n1), ds)));
    const ge = normalDerivative(tangent, el, scale(nn, ds));
    const ga = cross(b, g1), gb = cross(g1, a), gc = cross(d, g2), gd = cross(g2, c);
    const gi = scale(add(ga, gb), -1), gj = scale(add(gc, gd), -1);
    const gk = sub(add(ga, gd), ge), gl = add(add(gb, gc), ge);
    out.set(gi, 0); out.set(gj, 3); out.set(gk, 6); out.set(gl, 9);
  }
  return 0.5 * weight * angle * angle;
}

/** Optimizer memory carried between iterations and substeps. */
export interface History {
  lastGradient: Float64Array;
  lastUpdate: Float64Array;
  logScale: Float64Array;
}

export function initialHistory(vertexCount: number, initialScale: number): History {
  return {
    lastGradient: new Float64Array(vertexCount * 3),
    lastUpdate: new Float64Array(vertexCount * 3),
    logScale: new Float64Array(3).fill(Math.log(initialScale)),
  };
}

const softClip = (v: number) => 10 * Math.tanh(v / 10);
const silu = (v: number) => v / (1 + Math.exp(-v));

function erf(v: number): number {
  // Abramowitz & Stegun 7.1.26, |error| < 1.5e-7. The WGSL solver uses the same formula.
  const sign = v < 0 ? -1 : 1;
  const a = Math.abs(v);
  const t = 1 / (1 + 0.3275911 * a);
  const poly = ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return sign * (1 - poly * Math.exp(-a * a));
}
const gelu = (v: number) => 0.5 * v * (1 + erf(v * Math.SQRT1_2));

/**
 * y = W x + b, the solver's hot loop: nearly all of a step's time is spent here.
 */
function linear(weight: Float64Array, bias: Float64Array, input: Float64Array, inOffset: number,
                inSize: number, output: Float64Array, outOffset: number, outSize: number) {
  const quads = inSize & ~3;
  for (let n = 0; n < outSize; n++) {
    // Four running sums: one sum would make every addition wait for the one before it.
    let a = 0, b = 0, c = 0, d = 0;
    let w = n * inSize, i = inOffset;
    for (const end = w + quads; w < end; w += 4, i += 4) {
      a += weight[w] * input[i];
      b += weight[w + 1] * input[i + 1];
      c += weight[w + 2] * input[i + 2];
      d += weight[w + 3] * input[i + 3];
    }
    for (let k = quads; k < inSize; k++) a += weight[w++] * input[i++];
    output[outOffset + n] = bias[n] + ((a + b) + (c + d));
  }
}

/** The weights as float64 arrays (see `linear`), converted once per checkpoint. */
const widened = new WeakMap<OptimizerWeights, Map<string, Float64Array>>();
function widen(weights: OptimizerWeights, name: string): Float64Array {
  let tensors = widened.get(weights);
  if (!tensors) widened.set(weights, tensors = new Map());
  let tensor = tensors.get(name);
  if (!tensor) tensors.set(name, tensor = Float64Array.from(weights.tensors[name].data));
  return tensor;
}

function layerNorm(gamma: Float64Array, beta: Float64Array, input: Float64Array, inOffset: number,
                   output: Float64Array, outOffset: number) {
  let mean = 0;
  const W = gamma.length;
  for (let k = 0; k < W; k++) mean += input[inOffset + k];
  mean /= W;
  let variance = 0;
  for (let k = 0; k < W; k++) variance += (input[inOffset + k] - mean) ** 2;
  const inv = 1 / Math.sqrt(variance / W + LN_EPS);
  for (let k = 0; k < W; k++) output[outOffset + k] = (input[inOffset + k] - mean) * inv * gamma[k] + beta[k];
}

/**
 * LearnedOptimizer.forward for batch size 1. Mutates `history`; returns the per-vertex update.
 * The update is made with the scale the network asks for; what `history` carries on to the next
 * call is at most `maxLogScale` (see `stepScaleCap`).
 */
export function networkUpdate(weights: OptimizerWeights, model: ClothModel, gradient: Float64Array,
                              history: History, maxLogScale = Infinity): Float64Array {
  const t = (name: string) => widen(weights, name);
  const n = model.vertexCount, W = weights.width;
  const raw = new Float64Array(gradient);
  let peak = 0;
  for (let v = 0; v < n; v++) {
    for (let c = 0; c < 3; c++) {
      if (model.pinned[v]) raw[3 * v + c] = 0;
      peak = Math.max(peak, Math.abs(raw[3 * v + c]));
    }
  }
  const safePeak = peak > 0 ? peak : 1;
  let meanSquare = 0;
  for (let i = 0; i < raw.length; i++) meanSquare += (raw[i] / safePeak) ** 2;
  meanSquare /= Math.max(model.freeCount * 3, 1);
  const rms = Math.max(peak * Math.sqrt(Math.max(meanSquare, TINY)), TINY);

  const hidden = new Float64Array(n * W);
  const normed = new Float64Array(n * W);
  const features = new Float64Array(9);
  const stage = new Float64Array(W);
  for (let v = 0; v < n; v++) {
    const pinned = model.pinned[v] === 1;
    for (let c = 0; c < 3; c++) {
      features[c] = softClip(raw[3 * v + c] / rms);
      features[3 + c] = softClip((pinned ? 0 : history.lastGradient[3 * v + c]) / rms);
      const updateScale = Math.max(Math.exp(history.logScale[c]), TINY);
      features[6 + c] = softClip((pinned ? 0 : history.lastUpdate[3 * v + c]) / updateScale);
    }
    linear(t('input_encoder.0.weight'), t('input_encoder.0.bias'), features, 0, 9, stage, 0, W);
    for (let k = 0; k < W; k++) stage[k] = silu(stage[k]);
    linear(t('input_encoder.2.weight'), t('input_encoder.2.bias'), stage, 0, W, hidden, v * W, W);
    layerNorm(t('blocks.0.norm1.weight'), t('blocks.0.norm1.bias'), hidden, v * W, normed, v * W);
  }

  const direction = new Float64Array(n * 3);
  const pooled = new Float64Array(W);
  const mean = new Float64Array(W);
  const residual = new Float64Array(W);
  const expanded = new Float64Array(4 * W);
  const out = new Float64Array(W);
  for (let v = 0; v < n; v++) {
    mean.fill(0);
    const start = model.neighborOffsets[v], end = model.neighborOffsets[v + 1];
    for (let e = start; e < end; e++) {
      const source = model.neighbors[e] * W;
      for (let k = 0; k < W; k++) mean[k] += normed[source + k];
    }
    for (let k = 0; k < W; k++) mean[k] /= Math.max(end - start, 1);
    linear(t('blocks.0.projection.weight'), t('blocks.0.projection.bias'), mean, 0, W, residual, 0, W);
    for (let k = 0; k < W; k++) residual[k] += hidden[v * W + k];
    layerNorm(t('blocks.0.norm2.weight'), t('blocks.0.norm2.bias'), residual, 0, stage, 0);
    linear(t('blocks.0.mlp.0.weight'), t('blocks.0.mlp.0.bias'), stage, 0, W, expanded, 0, 4 * W);
    for (let k = 0; k < 4 * W; k++) expanded[k] = gelu(expanded[k]);
    linear(t('blocks.0.mlp.2.weight'), t('blocks.0.mlp.2.bias'), expanded, 0, 4 * W, out, 0, W);
    for (let k = 0; k < W; k++) out[k] += residual[k];
    layerNorm(t('output_norm.weight'), t('output_norm.bias'), out, 0, stage, 0);
    for (let k = 0; k < W; k++) pooled[k] += stage[k];
    linear(t('direction_head.0.weight'), t('direction_head.0.bias'), stage, 0, W, out, 0, W);
    for (let k = 0; k < W; k++) out[k] = silu(out[k]);
    linear(t('direction_head.2.weight'), t('direction_head.2.bias'), out, 0, W, direction, 3 * v, 3);
    for (let c = 0; c < 3; c++) direction[3 * v + c] = Math.tanh(direction[3 * v + c]);
  }

  for (let k = 0; k < W; k++) pooled[k] /= n;
  linear(t('scale_head.0.weight'), t('scale_head.0.bias'), pooled, 0, W, out, 0, W);
  for (let k = 0; k < W; k++) out[k] = silu(out[k]);
  const controller = new Float64Array(3);
  linear(t('scale_head.2.weight'), t('scale_head.2.bias'), out, 0, W, controller, 0, 3);

  const update = new Float64Array(n * 3);
  for (let c = 0; c < 3; c++) {
    history.logScale[c] = Math.max(history.logScale[c] + 2 * Math.tanh(controller[c] / 2) - 1, MIN_LOG_SCALE);
    const stepScale = Math.exp(history.logScale[c]);
    for (let v = 0; v < n; v++) update[3 * v + c] = stepScale * direction[3 * v + c];
    history.logScale[c] = Math.min(history.logScale[c], maxLogScale);
  }
  history.lastGradient = raw;
  history.lastUpdate = update;
  return update;
}

/** Acceleration from air drag on each face (wind, or the cloth moving through still air), lumped to vertices and folded into the inertial target. */
function addWind(model: ClothModel, params: SolverParams, material: Material,
                 positions: Float64Array, velocity: Float64Array, inertial: Float64Array) {
  const [wx, wy, wz] = params.wind;
  if (params.windDrag === 0) return; // in still air the cloth's own motion is the relative wind
  const { faces } = model;
  // Per vertex: the drag force, and the drag coefficient of the area it carries.
  const force = new Float64Array(inertial.length), carried = new Float64Array(model.vertexCount);
  for (let f = 0; f < model.faceCount; f++) {
    const i = 3 * faces[3 * f], j = 3 * faces[3 * f + 1], k = 3 * faces[3 * f + 2];
    const a: V = [positions[j] - positions[i], positions[j + 1] - positions[i + 1], positions[j + 2] - positions[i + 2]];
    const b: V = [positions[k] - positions[i], positions[k + 1] - positions[i + 1], positions[k + 2] - positions[i + 2]];
    const n = cross(a, b); // length is twice the face area
    const twiceArea = Math.hypot(...n);
    if (!(twiceArea > 1e-12)) continue;
    const rx = wx - (velocity[i] + velocity[j] + velocity[k]) / 3;
    const ry = wy - (velocity[i + 1] + velocity[j + 1] + velocity[k + 1]) / 3;
    const rz = wz - (velocity[i + 2] + velocity[j + 2] + velocity[k + 2]) / 3;
    // force = drag * area * dot(unit normal, relative wind) * unit normal; a third goes to each corner
    const s = params.windDrag * 0.5 * (n[0] * rx + n[1] * ry + n[2] * rz) / twiceArea / 3;
    for (const o of [i, j, k]) {
      force[o] += s * n[0]; force[o + 1] += s * n[1]; force[o + 2] += s * n[2];
      carried[o / 3] += params.windDrag * 0.5 * twiceArea / 3;
    }
  }
  // The force is taken at the old velocity. Dividing by 1 + dt * drag / mass keeps it from ever
  // reversing the motion it opposes, however light the vertex or stretched its faces.
  for (let v = 0; v < model.vertexCount; v++) {
    const mass = model.vertexArea[v] * material.density;
    const gain = params.dt * params.dt / (mass + params.dt * carried[v]);
    for (let c = 0; c < 3; c++) inertial[3 * v + c] += gain * force[3 * v + c];
  }
}

export class CpuSolver implements SolverBackend {
  readonly kind = 'cpu' as const;
  readonly vertexCount: number;
  positions: Float64Array;
  velocity: Float64Array;
  /** Per vertex, the velocity before the current one, along gravity (for the adaptive start). */
  private before: Float64Array;
  /** The slide each vertex carries over to the next substep (see `frictionStick`). */
  private carried: Float64Array;
  /** The mesh collider contacts of the substep before (see `before` in queryBody). */
  private lastBody?: BodyContacts;
  history: History;
  readonly contacts: ContactTracker;
  private meanEdge: number;
  private pinTargets: Float64Array;

  constructor(private model: ClothModel, private weights: OptimizerWeights, positions: Float32Array) {
    this.vertexCount = model.vertexCount;
    this.contacts = new ContactTracker(model);
    this.meanEdge = edgeLengths(model).mean;
    this.positions = Float64Array.from(positions);
    this.velocity = new Float64Array(positions.length);
    this.before = new Float64Array(model.vertexCount);
    this.carried = new Float64Array(positions.length);
    this.lastBody = undefined;
    this.pinTargets = Float64Array.from(positions);
    this.history = initialHistory(model.vertexCount, weights.initialScale);
  }

  step(params: SolverParams, material: Material, colliders: ColliderData[], frame?: BodyFrame) {
    const { model } = this;
    const n = model.vertexCount;
    const damping = params.damping ? Math.exp(-params.damping * params.dt) : 1;
    const inertial = new Float64Array(n * 3);
    for (let i = 0; i < n * 3; i++) inertial[i] = this.positions[i] + params.dt * damping * this.velocity[i];
    addWind(model, params, material, this.positions, this.velocity, inertial);
    this.constrain(inertial);
    // Contact pairs are detected at the start of every substep, and again within it whenever a
    // vertex has reached its budget (see REFRESH in contact.ts).
    let contacts: ContactTracker | undefined;
    let budget = 0, radius = 0;
    const sticking = !!params.frictionStick && params.selfContactStiffness !== 0;
    let floor = 0;
    if (params.selfContact) {
      contacts = this.contacts;
      const settings = contactSettings(this.meanEdge, params.selfContactQueryRadius, params.selfContactRadius);
      contacts.rings = settings.rings;
      budget = settings.budget;
      radius = settings.radius;
      floor = settings.floor;
    } else {
      this.contacts.reset();
    }
    /** Detect the pairs at `at`, each vertex with the radius its way from `from` to `target` asks for (see RADII in contact.ts). */
    const detect = (at: Float64Array, target: Float64Array, from: Float64Array) => {
      const { radii } = contacts!;
      for (let v = 0; v < n; v++) {
        const travel = Math.hypot(target[3 * v] - from[3 * v], target[3 * v + 1] - from[3 * v + 1], target[3 * v + 2] - from[3 * v + 2]);
        radii[v] = travelRadius(travel, params.dt, floor, radius);
      }
      contacts!.detect(at, radius, sticking, true);
    };
    const dat = contacts && params.selfContactTruncation ? contacts : undefined;
    const body = frame && params.contactStiffness !== 0 ? bodyContacts(frame, this.positions, params.contactRadius, params.triangleContact ? model.faces : undefined, this.lastBody) : undefined;
    this.lastBody = body;
    // Targets inside a mesh collider are moved out of it (see BODY_START_GAP).
    // The contact planes that did so, for LIFTED below: the vertex's own, and that of its deepest triangle.
    const liftedOwn = new Uint8Array(n), liftedFace = new Int32Array(n).fill(-1);
    if (body) {
      for (let v = 0; v < n; v++) {
        if (!body.hit[v] || model.pinned[v]) continue;
        const p = body.planes.subarray(9 * v, 9 * v + 6);
        const gap = (inertial[3 * v] - p[0]) * p[3] + (inertial[3 * v + 1] - p[1]) * p[4] + (inertial[3 * v + 2] - p[2]) * p[5];
        const lift = BODY_START_GAP * params.contactRadius - gap;
        if (!(lift > 0)) continue;
        liftedOwn[v] = 1;
        for (let c = 0; c < 3; c++) inertial[3 * v + c] += lift * p[3 + c];
      }
      // And so are triangles whose centre would start inside it: each corner moves by what the
      // deepest of its triangles lacks. The other two corners are taken without the wind, which
      // is what the WebGPU solver has at hand there.
      const plain = new Float64Array(n * 3);
      for (let v = 0; v < n; v++) {
        for (let c = 0; c < 3; c++) {
          plain[3 * v + c] = model.pinned[v] ? inertial[3 * v + c] : this.positions[3 * v + c] + params.dt * damping * this.velocity[3 * v + c];
        }
        if (!body.hit[v] || model.pinned[v]) continue;
        const p = body.planes.subarray(9 * v, 9 * v + 6);
        const gap = (plain[3 * v] - p[0]) * p[3] + (plain[3 * v + 1] - p[1]) * p[4] + (plain[3 * v + 2] - p[2]) * p[5];
        const lift = Math.max(BODY_START_GAP * params.contactRadius - gap, 0);
        for (let c = 0; c < 3; c++) plain[3 * v + c] += lift * p[3 + c];
      }
      const lifts = new Float64Array(n * 3);
      for (let v = 0; v < n; v++) {
        if (model.pinned[v]) continue;
        let most = 0;
        for (let e = model.vertexFaceOffsets[v]; e < model.vertexFaceOffsets[v + 1]; e++) {
          const f = model.vertexFaces[e] >> 2;
          if (!body.faceHit[f]) continue;
          const p = body.facePlanes.subarray(9 * f, 9 * f + 6);
          let gap = 0;
          for (let c = 0; c < 3; c++) {
            let centre = 0;
            for (let corner = 0; corner < 3; corner++) {
              const w = model.faces[3 * f + corner];
              centre += w === v ? inertial[3 * v + c] : plain[3 * w + c];
            }
            gap += (centre / 3 - p[c]) * p[3 + c];
          }
          const lift = BODY_START_GAP * params.contactRadius - gap;
          if (lift > most) {
            most = lift;
            liftedFace[v] = f;
            for (let c = 0; c < 3; c++) lifts[3 * v + c] = lift * p[3 + c];
          }
        }
      }
      for (let i = 0; i < n * 3; i++) inertial[i] += lifts[i];
    }
    const start = Float64Array.from(inertial);
    const pull = Math.hypot(...params.gravity);
    if (params.adaptiveStart && pull > 0) {
      // As far along gravity as the vertex gained speed that way in the last substep (see types.ts).
      const down = params.gravity.map((g) => g / pull), most = pull * params.dt * params.dt;
      for (let v = 0; v < n; v++) {
        if (model.pinned[v]) continue;
        const now = this.velocity[3 * v] * down[0] + this.velocity[3 * v + 1] * down[1] + this.velocity[3 * v + 2] * down[2];
        const fall = Math.min(Math.max((now - this.before[v]) * params.dt, 0), most);
        for (let c = 0; c < 3; c++) start[3 * v + c] += fall * down[c];
      }
    }
    let candidate: Float64Array = start;
    if (contacts) detect(this.positions, start, this.positions);
    if (dat) {
      candidate = this.positions;
      for (let round = 0; round < START_ROUNDS; round++) {
        candidate = dat.truncate(start, candidate);
        if (!dat.refresh) break;
        detect(candidate, start, candidate);
      }
    }
    const gradient = new Float64Array(n * 3);
    const maxLogScale = stepScaleCap(params.selfContact, budget, this.meanEdge, params.selfContactQueryRadius, params.selfContactRadius);
    const input: EnergyInputs = {
      model, params, material, colliders, x: candidate, inertial, current: this.positions, contacts,
      body, carried: params.frictionStick ? this.carried : undefined,
    };
    // Divergence guard (see DIVERGENCE_GUARD): remember the candidate with the smallest gradient.
    let smallest = Infinity, last = Infinity, kept: Float64Array | undefined;
    for (let iteration = 0; iteration < params.iterations; iteration++) {
      evaluateEnergy(input, gradient);
      let squares = 0;
      for (let v = 0; v < n; v++) {
        if (!model.pinned[v]) squares += gradient[3 * v] ** 2 + gradient[3 * v + 1] ** 2 + gradient[3 * v + 2] ** 2;
      }
      last = Math.sqrt(squares / Math.max(3 * model.freeCount, 1));
      if (last < smallest) {
        smallest = last;
        kept = Float64Array.from(candidate);
      }
      const update = networkUpdate(this.weights, model, gradient, this.history, maxLogScale);
      const proposed = new Float64Array(n * 3);
      for (let v = 0; v < n; v++) {
        for (let c = 0; c < 3; c++) {
          const i = 3 * v + c;
          proposed[i] = model.pinned[v] ? this.pinTargets[i] : candidate[i] + update[i];
        }
      }
      const next = dat ? dat.truncate(proposed, candidate) : proposed;
      // The pairs the next iteration works with; the last iteration's are the ones settled below.
      if (dat?.refresh && iteration + 1 < params.iterations) detect(next, proposed, candidate);
      const applied = new Float64Array(n * 3);
      for (let i = 0; i < n * 3; i++) applied[i] = next[i] - candidate[i];
      candidate.set(next);
      this.history.lastUpdate = applied;
    }
    if (kept && !(last <= DIVERGENCE_GUARD * smallest)) {
      candidate.set(kept);
      this.history.logScale.fill(Math.log(this.weights.initialScale));
    }
    // Sticking friction: what a vertex on a collider slid, on top of what it carried, is carried
    // on, up to the length at which friction is at its full strength. Off a collider, nothing.
    // Cloth on cloth likewise, per contact pair.
    if (contacts && params.frictionStick && params.selfContactStiffness !== 0) {
      contacts.settle(candidate, this.positions, params.selfContactRadius, params.frictionEps * params.dt);
    }
    {
      const reach = params.frictionEps * params.dt, plane = new Float64Array(6);
      for (let v = 0; v < n; v++) {
        const o = 3 * v;
        let touched = false, mx = 0, my = 0, mz = 0;
        const near = (p: ArrayLike<number>, at: number) =>
          (candidate[o] - p[at]) * p[at + 3] + (candidate[o + 1] - p[at + 1]) * p[at + 4] + (candidate[o + 2] - p[at + 2]) * p[at + 5] < params.contactRadius;
        if (params.frictionStick && params.contactStiffness !== 0) {
          for (const c of colliders) {
            if (c.kind === ColliderKind.None) continue;
            colliderPlane(c, this.positions[o], this.positions[o + 1], this.positions[o + 2], plane);
            if (near(plane, 0)) { touched = true; [mx, my, mz] = c.motion; }
          }
          if (body?.hit[v] && near(body.planes, 9 * v)) {
            touched = true;
            mx = body.planes[9 * v + 6]; my = body.planes[9 * v + 7]; mz = body.planes[9 * v + 8];
          }
        }
        let sx = 0, sy = 0, sz = 0;
        if (touched) {
          sx = candidate[o] - this.positions[o] - mx + this.carried[o];
          sy = candidate[o + 1] - this.positions[o + 1] - my + this.carried[o + 1];
          sz = candidate[o + 2] - this.positions[o + 2] - mz + this.carried[o + 2];
          const length = Math.hypot(sx, sy, sz);
          if (length > reach) { sx *= reach / length; sy *= reach / length; sz *= reach / length; }
        }
        this.carried[o] = sx; this.carried[o + 1] = sy; this.carried[o + 2] = sz;
      }
    }
    const rawVelocity = new Float64Array(n * 3);
    const travelled = [0, 0, 0];
    /** LIFTED (see src/body.ts): no faster out of the collider along this plane's normal than the collider moves. */
    const leaveWith = (plane: Float64Array) => {
      let ahead = 0;
      for (let c = 0; c < 3; c++) ahead += (travelled[c] - plane[6 + c]) * plane[3 + c];
      if (ahead > 0) for (let c = 0; c < 3; c++) travelled[c] -= ahead * plane[3 + c];
    };
    for (let v = 0; v < n; v++) {
      for (let c = 0; c < 3; c++) travelled[c] = candidate[3 * v + c] - this.positions[3 * v + c];
      if (body && liftedOwn[v]) leaveWith(body.planes.subarray(9 * v, 9 * v + 9));
      if (body && liftedFace[v] >= 0) leaveWith(body.facePlanes.subarray(9 * liftedFace[v], 9 * liftedFace[v] + 9));
      for (let c = 0; c < 3; c++) {
        rawVelocity[3 * v + c] = travelled[c] / params.dt;
        this.positions[3 * v + c] = candidate[3 * v + c];
      }
    }
    {
      const pull = Math.hypot(...params.gravity);
      for (let v = 0; v < n; v++) {
        this.before[v] = pull > 0
          ? (this.velocity[3 * v] * params.gravity[0] + this.velocity[3 * v + 1] * params.gravity[1] + this.velocity[3 * v + 2] * params.gravity[2]) / pull
          : 0;
      }
    }
    // Blend each free vertex's velocity toward the mean of its graph neighbours (itself included).
    const blend = params.velocitySmoothing;
    for (let v = 0; v < n; v++) {
      const start = model.neighborOffsets[v], end = model.neighborOffsets[v + 1];
      for (let c = 0; c < 3; c++) {
        let mean = 0;
        for (let e = start; e < end; e++) mean += rawVelocity[3 * model.neighbors[e] + c];
        mean /= Math.max(end - start, 1);
        const own = rawVelocity[3 * v + c];
        this.velocity[3 * v + c] = model.pinned[v] || blend === 0 ? own : own + blend * (mean - own);
      }
    }
  }

  private constrain(target: Float64Array) {
    for (let v = 0; v < this.model.vertexCount; v++) {
      if (!this.model.pinned[v]) continue;
      for (let c = 0; c < 3; c++) target[3 * v + c] = this.pinTargets[3 * v + c];
    }
  }

  async readPositions() {
    return Float32Array.from(this.positions);
  }

  setPinTargets(targets: Float32Array) {
    this.pinTargets = Float64Array.from(targets);
  }

  reset(positions: Float32Array, velocities?: Float32Array) {
    this.positions = Float64Array.from(positions);
    this.velocity = velocities ? Float64Array.from(velocities) : new Float64Array(positions.length);
    // Given velocities count as steady: no gain yet (gravity is taken to point down here).
    this.before = Float64Array.from({ length: this.model.vertexCount }, (_, v) => -this.velocity[3 * v + 1]);
    this.carried = new Float64Array(positions.length);
    this.pinTargets = Float64Array.from(positions);
    this.history = initialHistory(this.model.vertexCount, this.weights.initialScale);
    this.contacts.reset();
  }

  dispose() {}
}

import { Matrix4, Vector3, type BufferAttribute, type Mesh, type SkinnedMesh } from 'three';
import { buildBody, fitMargins, refitBody, type BodyFrame, type BodyMesh } from './body';
import { CpuSolver } from './cpu';
import { GpuSolver } from './gpu/solver';
import { buildModel, type ClothModel } from './model';
import {
  ColliderKind, DEFAULT_MATERIAL, DEFAULT_PARAMS, MAX_COLLIDERS,
  type ColliderData, type Material, type SolverBackend, type SolverParams,
} from './types';
import { loadWeights, parseWeights, type OptimizerWeights } from './weights';

export { DEFAULT_MATERIAL, DEFAULT_PARAMS, MAX_COLLIDERS } from './types';
export type { Material, SolverParams } from './types';
export type { OptimizerWeights } from './weights';
export { loadWeights, parseWeights } from './weights';
export { SmoothSurface } from './smooth';
export { cutAlong, splitEdges } from './cut';
export { layerGarments } from './layers';

export interface DrapeOptions {
  /** URL of a weights file (nedo-48.bin, nedo-weights.bin), its bytes, or already-parsed weights. */
  weights: string | URL | ArrayBuffer | OptimizerWeights;
  /** 'auto' uses WebGPU when the browser has it and falls back to the (very slow) CPU solver. */
  backend?: 'auto' | 'webgpu' | 'cpu';
  /**
   * Reuse an existing GPUDevice instead of requesting one. For float16, create it with
   * `requiredFeatures: ['shader-f16']`.
   */
  device?: GPUDevice;
  /**
   * Number format of the network on WebGPU. 'auto' uses float16 where the device has the
   * shader-f16 feature (about twice as fast) and float32 otherwise.
   */
  precision?: 'auto' | 'float32' | 'float16';
  params?: Partial<SolverParams>;
  /** For measuring: ask for the timestamp-query feature, which the WebGPU solver's `profiling` needs. */
  profile?: boolean;
}

export interface ClothOptions {
  /** Vertices to pin: indices into the mesh's position attribute, or a test on world position. */
  pin?: ArrayLike<number> | ((position: Vector3, index: number) => boolean);
  material?: Partial<Material>;
  /** Vertices closer than this (in mesh units) are welded into one simulated vertex. Default 1e-5. */
  weldTolerance?: number;
  /**
   * Where the cloth is and how it moves when it is added, if not at rest in the shape of the
   * mesh: world positions, and optionally velocities, three numbers per vertex of the mesh's
   * position attribute. The mesh's geometry is still the cloth's rest shape; it is moved to these
   * positions. This is how a cloth carries on after its mesh was changed (see `cutAlong`).
   */
  start?: { positions: ArrayLike<number>; velocities?: ArrayLike<number> };
  /**
   * This cloth's own collider contact radius, in place of `params.contactRadius`. Cloth settles
   * about 0.9 of it away from a collider, so a larger value keeps a garment clear of another one
   * worn under it (cloths added separately do not collide with each other).
   */
  contactRadius?: number;
}

export class SphereCollider {
  readonly center = new Vector3();
  /** @internal */ previous = new Vector3();
  constructor(center: Vector3, public radius: number) {
    this.center.copy(center);
    this.previous.copy(center);
  }
}

export class PlaneCollider {
  readonly normal = new Vector3();
  /** Points on the plane satisfy dot(normal, x) = offset. */
  constructor(normal: Vector3, public offset: number) {
    this.normal.copy(normal).normalize();
  }
}

/**
 * A triangle mesh the cloth collides with, such as a character. The mesh is read again at every
 * `step()`, so move it, animate it or skin it as usual. Its triangles must face outward; an open
 * mesh works as long as the cloth stays on its front side.
 */
export class MeshCollider {
  /**
   * Keeps the cloth this far outside the mesh's triangles, in metres; change it at any time. Only
   * cloth vertices collide, so between them a cloth triangle cuts across the collider's curves:
   * by about d² / (8 R) for cloth edges of length d on a curve of radius R. Set the margin to that.
   */
  margin: number;
  /**
   * Extra margin per vertex of the mesh, added to `margin`; assign a new array to change it. For
   * parts thinner than the cloth's edges, such as fingers: the cloth's vertices pass either side
   * of them and the cloth ends up wrapped around the part. A margin of about half a cloth edge
   * there turns a hand into a mitten the cloth cannot slip around.
   */
  vertexMargin: ArrayLike<number> | null;
  /** @internal */ applied: { margin: number; vertexMargin: ArrayLike<number> | null } | null = null;
  /** @internal */
  constructor(readonly mesh: Mesh, margin: number,
              /** @internal */ readonly triangles?: (a: number, b: number, c: number) => boolean,
              vertexMargin: ArrayLike<number> | null = null) {
    this.margin = margin;
    this.vertexMargin = vertexMargin;
  }
}

export interface MeshColliderOptions {
  /** Distance the cloth is kept outside the triangles, in metres; see `MeshCollider.margin`. */
  margin?: number;
  /**
   * Keep only the triangles this returns true for (it gets the three vertex indices). Leave out
   * what the cloth should not touch: parts it never reaches, and thin, fast parts such as hands,
   * which would otherwise sweep through the cloth and fling it about.
   */
  triangles?: (a: number, b: number, c: number) => boolean;
  /** Extra margin per vertex of the mesh; see `MeshCollider.vertexMargin`. */
  vertexMargin?: ArrayLike<number>;
}

export type Collider = SphereCollider | PlaneCollider;

/** World-space triangles of a mesh; skinning and morph targets are applied. */
function sampleMesh(mesh: Mesh, positions: Float32Array, offset: number) {
  mesh.updateWorldMatrix(true, false);
  // A skinned mesh is posed by its bones, which the renderer would only update at the next draw.
  // The same goes for the matrix that takes the skinned result back into the mesh's own space.
  const skinned = (mesh as SkinnedMesh).isSkinnedMesh ? (mesh as SkinnedMesh) : null;
  if (skinned) {
    for (const bone of skinned.skeleton.bones) bone.updateWorldMatrix(true, false);
    skinned.bindMatrixInverse.copy(skinned.bindMode === 'detached' ? skinned.bindMatrix : skinned.matrixWorld).invert();
  }
  const geometry = mesh.geometry;
  const count = geometry.getAttribute('position').count;
  const morphed = !!geometry.morphAttributes.position?.length;
  if (skinned && !morphed) {
    // Same result as getVertexPosition, which multiplies four matrix pairs for every vertex: here
    // each bone's matrix is built once. On a 28,000-vertex character this took 0.5 ms instead of 4.
    const { bind, bones, weights } = skinData(skinned);
    const boneCount = skinned.skeleton.bones.length;
    const palette = new Float32Array(16 * boneCount);
    for (let b = 0; b < boneCount; b++) {
      scratch.multiplyMatrices(skinned.skeleton.bones[b].matrixWorld, skinned.skeleton.boneInverses[b]).toArray(palette, 16 * b);
    }
    const out = scratch.multiplyMatrices(mesh.matrixWorld, skinned.bindMatrixInverse).elements;
    for (let i = 0; i < count; i++) {
      const x = bind[3 * i], y = bind[3 * i + 1], z = bind[3 * i + 2];
      let sx = 0, sy = 0, sz = 0;
      for (let k = 4 * i; k < 4 * i + 4; k++) {
        const weight = weights[k];
        if (weight === 0) continue;
        const m = 16 * bones[k];
        sx += weight * (palette[m] * x + palette[m + 4] * y + palette[m + 8] * z + palette[m + 12]);
        sy += weight * (palette[m + 1] * x + palette[m + 5] * y + palette[m + 9] * z + palette[m + 13]);
        sz += weight * (palette[m + 2] * x + palette[m + 6] * y + palette[m + 10] * z + palette[m + 14]);
      }
      positions[offset + 3 * i] = out[0] * sx + out[4] * sy + out[8] * sz + out[12];
      positions[offset + 3 * i + 1] = out[1] * sx + out[5] * sy + out[9] * sz + out[13];
      positions[offset + 3 * i + 2] = out[2] * sx + out[6] * sy + out[10] * sz + out[14];
    }
    return;
  }
  const point = new Vector3();
  for (let i = 0; i < count; i++) {
    mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld);
    positions[offset + 3 * i] = point.x;
    positions[offset + 3 * i + 1] = point.y;
    positions[offset + 3 * i + 2] = point.z;
  }
}

const scratch = new Matrix4();
const skinCache = new WeakMap<object, { version: number; bind: Float32Array; bones: Uint16Array; weights: Float32Array }>();

/** Bind-space positions, bone indices and weights of a skinned mesh as flat arrays, read once. */
function skinData(mesh: SkinnedMesh) {
  const geometry = mesh.geometry;
  const position = geometry.getAttribute('position'), skinIndex = geometry.getAttribute('skinIndex'), skinWeight = geometry.getAttribute('skinWeight');
  const version = (position as BufferAttribute).version + (skinIndex as BufferAttribute).version + (skinWeight as BufferAttribute).version;
  let data = skinCache.get(geometry);
  if (!data || data.version !== version || data.bind.length !== 3 * position.count) {
    const count = position.count;
    data = { version, bind: new Float32Array(3 * count), bones: new Uint16Array(4 * count), weights: new Float32Array(4 * count) };
    const point = new Vector3();
    for (let i = 0; i < count; i++) {
      point.fromBufferAttribute(position, i).applyMatrix4(mesh.bindMatrix).toArray(data.bind, 3 * i);
      for (let k = 0; k < 4; k++) {
        data.bones[4 * i + k] = skinIndex.getComponent(i, k);
        data.weights[4 * i + k] = skinWeight.getComponent(i, k);
      }
    }
    skinCache.set(geometry, data);
  }
  return data;
}

/** A Three.js mesh driven by the solver. Change `material` at any time; it is read every step. */
export class DrapeCloth {
  material: Material;
  /** Collider contact radius of this cloth alone; undefined uses `params.contactRadius`. */
  contactRadius?: number;
  /** @internal */ pinsDirty = false;
  /** Per welded vertex, also the ones the solver does not see (see `solverIndex`). */
  private pinTargets: Float32Array;
  /** Pin targets reached at the end of the last step. */
  private pinApplied: Float32Array;
  private toLocal = new Matrix4();
  private solverStart: Float32Array;

  /** @internal */
  constructor(
    readonly mesh: Mesh,
    /** @internal */ readonly model: ClothModel,
    /** @internal */ readonly solver: SolverBackend,
    /** Welded vertex for each vertex of the mesh's position attribute. */
    readonly vertexMap: Uint32Array,
    private initial: Float32Array,
    material: Material,
    /**
     * @internal The solver's vertex for each welded vertex, or -1 for pinned vertices away from any
     * free cloth: those only follow their pins and are kept out of the solver.
     */
    readonly solverIndex: Int32Array,
    private pinnedAll: Uint8Array,
  ) {
    this.material = material;
    this.pinTargets = Float32Array.from(initial);
    this.pinApplied = Float32Array.from(initial);
    this.solverStart = this.compact(initial);
  }

  /** The solver's vertices out of an array over all welded vertices. */
  private compact(all: Float32Array, out = new Float32Array(3 * this.model.vertexCount)) {
    for (let w = 0; w < this.solverIndex.length; w++) {
      const v = this.solverIndex[w];
      if (v >= 0) out.set(all.subarray(3 * w, 3 * w + 3), 3 * v);
    }
    return out;
  }

  /** Number of simulated (welded) vertices. */
  get vertexCount() {
    return this.model.vertexCount;
  }

  /** Move a pinned vertex. `index` refers to the mesh's position attribute; `position` is in world space. */
  setPinPosition(index: number, position: Vector3) {
    const v = this.vertexMap[index];
    if (!this.pinnedAll[v]) throw new Error(`three-drape: vertex ${index} is not pinned`);
    this.pinTargets.set([position.x, position.y, position.z], 3 * v);
    this.pinsDirty = true;
  }

  /** Back to where the cloth was when it was added, at rest. (@internal `velocities`: per welded vertex.) */
  reset(velocities?: Float32Array) {
    this.pinTargets.set(this.initial);
    this.pinApplied.set(this.initial);
    this.pinsDirty = false;
    this.solver.reset(this.solverStart, velocities && this.compact(velocities));
    this.write(this.solverStart);
  }

  /**
   * @internal Pin targets for each of the coming substeps, or nothing if no pin moved. Pins travel
   * evenly over the substeps: arriving in the first one would yank the cloth attached to them.
   */
  pinFrames(substeps: number): Float32Array[] | null {
    if (!this.pinsDirty) return null;
    this.pinsDirty = false;
    const from = this.pinApplied, to = this.pinTargets;
    const index = this.solverIndex, count = 3 * this.model.vertexCount;
    const frames = Array.from({ length: substeps }, (_, s) => {
      const t = (s + 1) / substeps, frame = new Float32Array(count);
      for (let w = 0; w < index.length; w++) {
        const v = 3 * index[w], o = 3 * w;
        if (v < 0) continue;
        frame[v] = from[o] + (to[o] - from[o]) * t;
        frame[v + 1] = from[o + 1] + (to[o + 1] - from[o + 1]) * t;
        frame[v + 2] = from[o + 2] + (to[o + 2] - from[o + 2]) * t;
      }
      return frame;
    });
    this.pinApplied.set(to);
    return frames;
  }

  /** @internal Copy simulated world-space positions back into the mesh geometry. */
  write(positions: Float32Array) {
    const attribute = this.mesh.geometry.getAttribute('position') as BufferAttribute;
    const local = this.toLocal.copy(this.mesh.matrixWorld).invert().elements;
    for (let i = 0; i < this.vertexMap.length; i++) {
      const w = this.vertexMap[i], v = this.solverIndex[w];
      const source = v >= 0 ? positions : this.pinApplied, o = v >= 0 ? 3 * v : 3 * w;
      const x = source[o], y = source[o + 1], z = source[o + 2];
      attribute.setXYZ(i,
        local[0] * x + local[4] * y + local[8] * z + local[12],
        local[1] * x + local[5] * y + local[9] * z + local[13],
        local[2] * x + local[6] * y + local[10] * z + local[14]);
    }
    attribute.needsUpdate = true;
    this.mesh.geometry.computeVertexNormals();
    this.mesh.geometry.computeBoundingSphere();
  }
}

/** Weld coincident vertices (UV seams, non-indexed geometry) and move the mesh into world space. */
function extractCloth(mesh: Mesh, tolerance: number) {
  mesh.updateWorldMatrix(true, false);
  const geometry = mesh.geometry;
  const attribute = geometry.getAttribute('position');
  if (!attribute) throw new Error('three-drape: mesh geometry has no position attribute');
  const count = attribute.count;
  const vertexMap = new Uint32Array(count);
  const welded: number[] = [];
  const seen = new Map<string, number>();
  const point = new Vector3();
  for (let i = 0; i < count; i++) {
    point.fromBufferAttribute(attribute, i);
    const key = `${Math.round(point.x / tolerance)},${Math.round(point.y / tolerance)},${Math.round(point.z / tolerance)}`;
    let id = seen.get(key);
    if (id === undefined) {
      id = welded.length / 3;
      seen.set(key, id);
      point.applyMatrix4(mesh.matrixWorld);
      welded.push(point.x, point.y, point.z);
    }
    vertexMap[i] = id;
  }
  const index = geometry.getIndex();
  const corners = index ? index.count : count;
  const faces: number[] = [];
  for (let c = 0; c + 2 < corners; c += 3) {
    const a = vertexMap[index ? index.getX(c) : c];
    const b = vertexMap[index ? index.getX(c + 1) : c + 1];
    const d = vertexMap[index ? index.getX(c + 2) : c + 2];
    if (a !== b && b !== d && a !== d) faces.push(a, b, d);
  }
  return { rest: Float32Array.from(welded), faces: Uint32Array.from(faces), vertexMap };
}

/**
 * The part of a cloth the solver needs: every triangle with a free vertex, and the triangles across
 * their edges (for bending). What is left is pinned cloth that no free vertex feels; giving it to
 * the solver costs time, and a large pinned share makes the pretrained optimizer erratic (a dress
 * with a pinned bodice and a short skirt came apart while walking).
 */
function simulatedPart(rest: Float32Array, faces: Uint32Array, pinned: Uint8Array) {
  const count = rest.length / 3, faceCount = faces.length / 3;
  const active = new Uint8Array(faceCount);
  const edgeActive = new Set<number>();
  const edgeKey = (a: number, b: number) => (a < b ? a * count + b : b * count + a);
  for (let f = 0; f < faceCount; f++) {
    const [a, b, c] = faces.subarray(3 * f, 3 * f + 3);
    if (pinned[a] && pinned[b] && pinned[c]) continue;
    active[f] = 1;
    edgeActive.add(edgeKey(a, b)).add(edgeKey(b, c)).add(edgeKey(c, a));
  }
  const solverIndex = new Int32Array(count).fill(-1);
  const keptFaces: number[] = [], keptRest: number[] = [], keptPinned: number[] = [];
  for (let f = 0; f < faceCount; f++) {
    const [a, b, c] = faces.subarray(3 * f, 3 * f + 3);
    if (!active[f] && !edgeActive.has(edgeKey(a, b)) && !edgeActive.has(edgeKey(b, c)) && !edgeActive.has(edgeKey(c, a))) continue;
    for (const w of [a, b, c]) {
      if (solverIndex[w] < 0) {
        solverIndex[w] = keptPinned.length;
        keptRest.push(rest[3 * w], rest[3 * w + 1], rest[3 * w + 2]);
        keptPinned.push(pinned[w]);
      }
      keptFaces.push(solverIndex[w]);
    }
  }
  // Nothing free at all, or nothing to leave out: the cloth goes in as it is.
  if (!keptFaces.length || keptFaces.length === faces.length) {
    return { rest, faces, pinned, solverIndex: Int32Array.from({ length: count }, (_, w) => w) };
  }
  return { rest: Float32Array.from(keptRest), faces: Uint32Array.from(keptFaces), pinned: Uint8Array.from(keptPinned), solverIndex };
}

export class Drape {
  /** Solver settings; change any field between steps. */
  readonly params: SolverParams;
  readonly cloths: DrapeCloth[] = [];
  readonly colliders: Collider[] = [];
  readonly meshColliders: MeshCollider[] = [];
  /** All mesh colliders as one triangle soup, and its vertices at the previous and the current `step()`. */
  private body: BodyMesh | null = null;
  private bodyFrom = new Float32Array(0);
  private bodyTo = new Float32Array(0);
  private bodySignature = '';
  private bodyMoved = false;
  private bodyPlaced = false;
  /** Upper bound on substeps per `step()` call, so a slow frame cannot snowball. */
  maxSubsteps = 8;
  /** Wall-clock milliseconds the last `step()` took, including reading positions back. */
  lastStepMs = 0;
  /** Substeps the last `step()` ran. */
  lastSubsteps = 0;
  /**
   * How many `step()` calls may be under way at once. A step is submitted to the GPU in full when
   * it is called and its positions come back some milliseconds after the GPU is done, so with two
   * the next step is computed while the last one is on its way back. Results are written into the
   * meshes in order. Set it to 1 to have every step finish before the next one starts.
   */
  maxPending = 2;
  private pending: Promise<void> = Promise.resolve();
  private pendingCount = 0;

  private constructor(
    readonly backend: 'webgpu' | 'cpu',
    private weights: OptimizerWeights,
    private device: GPUDevice | null,
    params: Partial<SolverParams>,
    /** Number format the network runs in (always float32 on the CPU backend). */
    readonly precision: 'float32' | 'float16',
  ) {
    this.params = { ...DEFAULT_PARAMS, ...params };
  }

  static async create(options: DrapeOptions): Promise<Drape> {
    const source = options.weights;
    const weights = typeof source === 'string' || source instanceof URL ? await loadWeights(source)
      : source instanceof ArrayBuffer ? parseWeights(source) : source;
    const wanted = options.backend ?? 'auto';
    let device = options.device ?? null;
    if (!device && wanted !== 'cpu') {
      const adapter = await globalThis.navigator?.gpu?.requestAdapter({ powerPreference: 'high-performance' });
      const features: GPUFeatureName[] = adapter?.features.has('shader-f16') && options.precision !== 'float32' ? ['shader-f16'] : [];
      if (options.profile && adapter?.features.has('timestamp-query')) features.push('timestamp-query');
      device = (await adapter?.requestDevice({ requiredFeatures: features })) ?? null;
      if (!device && wanted === 'webgpu') throw new Error('three-drape: WebGPU is not available in this browser');
      if (!device) console.warn('three-drape: WebGPU is not available; using the CPU solver, which is only usable for tiny meshes');
    }
    const backend = device && wanted !== 'cpu' ? 'webgpu' : 'cpu';
    const half = backend === 'webgpu' && options.precision !== 'float32' && device!.features.has('shader-f16');
    if (backend === 'webgpu' && options.precision === 'float16' && !half) {
      throw new Error('three-drape: float16 needs the shader-f16 WebGPU feature, which this device does not have');
    }
    return new Drape(backend, weights, device, options.params ?? {}, half ? 'float16' : 'float32');
  }

  /** Start simulating a mesh. Its current world-space shape becomes the cloth's rest shape. */
  async addCloth(mesh: Mesh, options: ClothOptions = {}): Promise<DrapeCloth> {
    const { rest, faces, vertexMap } = extractCloth(mesh, options.weldTolerance ?? 1e-5);
    const pinned = new Uint8Array(rest.length / 3);
    if (typeof options.pin === 'function') {
      const point = new Vector3();
      for (let i = 0; i < vertexMap.length; i++) {
        point.fromArray(rest, 3 * vertexMap[i]);
        if (options.pin(point, i)) pinned[vertexMap[i]] = 1;
      }
    } else if (options.pin) {
      for (let i = 0; i < options.pin.length; i++) pinned[vertexMap[options.pin[i]]] = 1;
    }
    const part = simulatedPart(rest, faces, pinned);
    const model = buildModel(part.rest, part.faces, part.pinned);
    const solver = this.backend === 'webgpu'
      ? await GpuSolver.create(this.device!, model, this.weights, part.rest, this.precision === 'float16')
      : new CpuSolver(model, this.weights, part.rest);
    // Per welded vertex; of the mesh vertices welded into one, the last gives its values.
    const welded = (values: ArrayLike<number>) => {
      const out = new Float32Array(rest.length);
      for (let i = 0; i < vertexMap.length; i++) {
        for (let c = 0; c < 3; c++) out[3 * vertexMap[i] + c] = values[3 * i + c];
      }
      return out;
    };
    const { start } = options;
    const cloth = new DrapeCloth(mesh, model, solver, vertexMap, start ? welded(start.positions) : rest,
      { ...DEFAULT_MATERIAL, ...options.material }, part.solverIndex, pinned);
    cloth.contactRadius = options.contactRadius;
    if (start) cloth.reset(start.velocities && welded(start.velocities));
    this.cloths.push(cloth);
    return cloth;
  }

  removeCloth(cloth: DrapeCloth) {
    const at = this.cloths.indexOf(cloth);
    if (at >= 0) this.cloths.splice(at, 1);
    cloth.solver.dispose();
  }

  /**
   * Call after putting mesh colliders somewhere else by hand (a character snapped to another pose
   * or place): the next step() then takes them as standing where they are now. Without it the
   * colliders sweep from the old pose to the new one in a single step and drag the cloth along.
   */
  placeColliders() {
    this.bodyPlaced = true;
  }

  addSphere(center: Vector3, radius: number): SphereCollider {
    return this.addCollider(new SphereCollider(center, radius));
  }

  /** Half-space collider; cloth stays on the side the normal points to. */
  addPlane(normal: Vector3 = new Vector3(0, 1, 0), offset = 0): PlaneCollider {
    return this.addCollider(new PlaneCollider(normal, offset));
  }

  private addCollider<T extends Collider>(collider: T): T {
    if (this.colliders.length >= MAX_COLLIDERS) throw new Error(`three-drape: at most ${MAX_COLLIDERS} colliders are supported`);
    this.colliders.push(collider);
    return collider;
  }

  removeCollider(collider: Collider | MeshCollider) {
    const list: (Collider | MeshCollider)[] = collider instanceof MeshCollider ? this.meshColliders : this.colliders;
    const at = list.indexOf(collider);
    if (at >= 0) list.splice(at, 1);
  }

  /**
   * Collide the cloth with a triangle mesh. The mesh is followed as it moves or deforms; changing
   * its number of vertices or triangles is fine too, at the cost of rebuilding the search tree.
   */
  addMesh(mesh: Mesh, options: MeshColliderOptions = {}): MeshCollider {
    const collider = new MeshCollider(mesh, options.margin ?? 0, options.triangles, options.vertexMargin ?? null);
    this.meshColliders.push(collider);
    return collider;
  }

  /** Copy each collider's margin to its vertices, if any of them changed. */
  private setMargins(rebuilt = false) {
    const body = this.body!;
    let offset = 0, changed = false;
    for (const collider of this.meshColliders) {
      const { mesh, margin, vertexMargin, applied } = collider;
      const count = mesh.geometry.getAttribute('position').count;
      if (rebuilt || !applied || applied.margin !== margin || applied.vertexMargin !== vertexMargin) {
        for (let i = 0; i < count; i++) body.margins[offset + i] = Math.max(margin + (vertexMargin?.[i] ?? 0), 0);
        collider.applied = { margin, vertexMargin };
        changed = true;
      }
      offset += count;
    }
    if (changed) fitMargins(body);
  }

  /** Sample the mesh colliders and return their motion since the last call, or nothing without any. */
  private sampleBody(): { body: BodyMesh; from: Float32Array; to: Float32Array; travel: number } | undefined {
    if (!this.meshColliders.length) {
      this.body = null;
      this.bodySignature = '';
      return undefined;
    }
    const signature = this.meshColliders.map(({ mesh }) => {
      const geometry = mesh.geometry;
      mesh.updateWorldMatrix(true, false);
      // A mirrored mesh (negative scale) shows its triangles the other way round.
      const mirrored = mesh.matrixWorld.determinant() < 0;
      return `${mesh.uuid}:${geometry.uuid}:${geometry.getAttribute('position').count}:${geometry.getIndex()?.count ?? 0}:${mirrored}`;
    }).join('|');
    const rebuilt = signature !== this.bodySignature || !this.body;
    let total = 0;
    for (const { mesh } of this.meshColliders) total += mesh.geometry.getAttribute('position').count;
    const to = rebuilt ? new Float32Array(3 * total) : this.bodyFrom; // the pose before last is free to reuse
    const from = rebuilt ? to : this.bodyTo;
    let offset = 0;
    const faces: number[] = [];
    for (const { mesh, triangles } of this.meshColliders) {
      const geometry = mesh.geometry;
      const count = geometry.getAttribute('position').count;
      sampleMesh(mesh, to, 3 * offset);
      if (rebuilt) {
        const index = geometry.getIndex();
        const corners = index ? index.count : count;
        const order = mesh.matrixWorld.determinant() < 0 ? [0, 2, 1] : [0, 1, 2];
        for (let c = 0; c + 2 < corners; c += 3) {
          const corner = (k: number) => (index ? index.getX(c + k) : c + k);
          if (triangles && !triangles(corner(0), corner(1), corner(2))) continue;
          for (const k of order) faces.push(offset + corner(k));
        }
      }
      offset += count;
    }
    let travel = 0;
    if (this.bodyPlaced && !rebuilt) {
      // Put somewhere else (see placeColliders): the pose before this one is forgotten.
      from.set(to);
      refitBody(this.body!, from, to);
      this.bodyMoved = true;
      this.setMargins();
      this.bodyFrom = from;
      this.bodyTo = to;
      this.bodyPlaced = false;
      return { body: this.body!, from, to, travel: 0 };
    }
    this.bodyPlaced = false;
    if (rebuilt) {
      // A new collider starts at rest: nothing is known about where it came from.
      this.body = buildBody(to, faces);
      this.bodySignature = signature;
      this.bodyFrom = Float32Array.from(to);
      this.bodyTo = to;
      this.setMargins(true);
      return { body: this.body, from: this.bodyFrom, to, travel: 0 };
    }
    for (let i = 0; i < to.length; i += 3) {
      travel = Math.max(travel, (to[i] - from[i]) ** 2 + (to[i + 1] - from[i + 1]) ** 2 + (to[i + 2] - from[i + 2]) ** 2);
    }
    travel = Math.sqrt(travel);
    // Skip the refit (and the upload it triggers) while the collider has been standing still.
    if (travel > 0 || this.bodyMoved) refitBody(this.body!, from, to, true); // `from` is the last call's `to`
    this.bodyMoved = travel > 0;
    this.setMargins();
    this.bodyFrom = from;
    this.bodyTo = to;
    return { body: this.body!, from, to, travel };
  }

  /**
   * Advance the simulation by `seconds` (default: one substep) and write the result into the meshes.
   * Safe to call every frame without awaiting: with `maxPending` steps still under way, further
   * calls are ignored and return the promise of the last one. The substeps are submitted before
   * this returns; the promise resolves when the positions have been written.
   */
  step(seconds: number = this.params.dt): Promise<void> {
    if (this.pendingCount >= Math.max(1, this.maxPending)) return this.pending;
    const started = performance.now();
    const substeps = Math.max(1, Math.min(this.maxSubsteps, Math.round(seconds / this.params.dt)));
    const colliders = Array.from({ length: substeps }, (_, s) =>
      this.colliders.map((collider) => this.colliderData(collider, (s + 1) / substeps, substeps)));
    for (const collider of this.colliders) {
      if (collider instanceof SphereCollider) collider.previous.copy(collider.center);
    }
    const sampled = this.sampleBody();
    const frames = sampled && Array.from({ length: substeps }, (_, s): BodyFrame => ({
      body: sampled.body, from: sampled.from, to: sampled.to,
      start: s / substeps, end: (s + 1) / substeps, travel: sampled.travel / substeps,
    }));
    const cloths = [...this.cloths];
    const pins = cloths.map((cloth) => cloth.pinFrames(substeps));
    const params = { ...this.params };
    for (let s = 0; s < substeps; s++) {
      for (const [c, cloth] of cloths.entries()) {
        if (pins[c]) cloth.solver.setPinTargets(pins[c]![s]);
        const own = cloth.contactRadius === undefined ? params : { ...params, contactRadius: cloth.contactRadius };
        cloth.solver.step(own, cloth.material, colliders[s], frames?.[s]);
      }
    }
    // Asked for now, so that they hold this step's result whatever is submitted after it.
    const reads = cloths.map((cloth) => cloth.solver.readPositions());
    const before = this.pending;
    this.pendingCount++;
    this.pending = (async () => {
      await before.catch(() => undefined); // results are written in the order of the steps
      const positions = await Promise.all(reads);
      // A cloth taken off while this step was under way has no mesh to write to any more.
      cloths.forEach((cloth, c) => this.cloths.includes(cloth) && cloth.write(positions[c]));
      this.lastStepMs = performance.now() - started;
      this.lastSubsteps = substeps;
    })().finally(() => {
      this.pendingCount--;
    });
    return this.pending;
  }

  private colliderData(collider: Collider, fraction: number, substeps: number): ColliderData {
    if (collider instanceof PlaneCollider) {
      return { kind: ColliderKind.Plane, a: collider.normal.toArray(), r: collider.offset, motion: [0, 0, 0] };
    }
    const travel = new Vector3().subVectors(collider.center, collider.previous);
    const center = collider.previous.clone().addScaledVector(travel, fraction);
    return {
      kind: ColliderKind.Sphere, a: center.toArray(), r: collider.radius,
      motion: travel.divideScalar(substeps).toArray(),
    };
  }

  dispose() {
    for (const cloth of this.cloths.splice(0)) cloth.solver.dispose();
  }
}

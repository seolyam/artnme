import type { BodyFrame } from './body';

export type Vec3 = [number, number, number];

/** Cloth material. Units are SI; stiffnesses already include thickness (N/m). */
export interface Material {
  /** Surface density in kg/m². */
  density: number;
  /** Shear stiffness (mu of the membrane energy). */
  stretchStiffness: number;
  /** Area-preservation stiffness. */
  areaStiffness: number;
  /** Bending stiffness of the dihedral hinge energy. */
  bendStiffness: number;
  /** Coulomb friction against colliders. */
  friction: number;
}

export const DEFAULT_MATERIAL: Material = {
  density: 0.2,
  stretchStiffness: 10,
  areaStiffness: 20,
  bendStiffness: 1e-3,
  friction: 0.6,
};

/** Everything here can be changed between steps. */
export interface SolverParams {
  /** Substep length in seconds. The pretrained network was trained at 1/300. */
  dt: number;
  /** Learned-optimizer iterations per substep. */
  iterations: number;
  gravity: Vec3;
  /** Velocity damping rate in 1/s (0 = none). */
  damping: number;
  /**
   * Fraction of each vertex's velocity replaced by the average of its neighbours after every substep
   * (0 to 1). Leaves free fall and rigid translation untouched and removes vertex-scale jitter.
   */
  velocitySmoothing: number;
  /** Wind velocity in m/s. */
  wind: Vec3;
  /**
   * Air drag coefficient in kg/(m²·s): force per area on a face for every m/s of air moving through
   * it, wind and the cloth's own motion alike. 0 disables it. About 1 behaves like light fabric in
   * real air at walking speeds; the default is a faint drag that mostly lets wind push the cloth.
   */
  windDrag: number;
  /** Thickness of the penalty layer around colliders, in metres. */
  contactRadius: number;
  contactStiffness: number;
  /**
   * Friction smoothing velocity in m/s. Friction on colliders is at its full strength above this
   * speed and falls to nothing below it: there is no sticking, so cloth that a small force pulls
   * along a collider creeps at a part of this speed and does not come to rest. Smaller values
   * make the creep slower.
   */
  frictionEps: number;
  /** Cloth-cloth contact: the cloth collides with itself instead of passing through. */
  selfContact: boolean;
  /** Distance at which two pieces of cloth start to repel, in metres (the cloth's thickness). */
  selfContactRadius: number;
  selfContactStiffness: number;
  /**
   * Pairs closer than this are tracked as possible contacts, in metres. A vertex can move 0.425
   * of it before the pairs are detected again. 0 picks it automatically, per vertex and by how far
   * the vertex is about to move: at most 2 cm, or 0.6 of the mean edge length on a finer mesh.
   */
  selfContactQueryRadius: number;
  /**
   * Divide-and-Truncate: clip every update so listed pairs cannot pass through each other. Without
   * it only the penalty force keeps the cloth apart, and fast or thin contacts can tunnel.
   */
  selfContactTruncation: boolean;
  /**
   * Where a substep's first candidate starts (the reference's `initialization: adaptive`, from
   * VBD). Without it: at the inertial position, so gravity is left for the optimizer to find in
   * every substep. With it a vertex starts as far down as it fell faster during the last substep,
   * at most a full g dt²: cloth in free fall starts where it will end, cloth that rests on
   * something starts where it is.
   */
  adaptiveStart?: boolean;
  /**
   * Cloth sticks to colliders and to cloth. Without it friction acts on how far a vertex slid in one substep,
   * smoothed below `frictionEps`, so a vertex held by friction alone still creeps: a draped sheet
   * went on sliding at a millimetre a second for half a minute. With it the slide a vertex has
   * not been let go of is carried from substep to substep (at most frictionEps dt of it), and
   * friction acts on the sum: a pull smaller than the friction is met in full and the vertex
   * stays where it is. Sliding friction is the same either way. Between cloth and cloth it is each
   * contact pair that carries a slide; a pair keeps it for as long as it stays listed and touching.
   */
  frictionStick?: boolean;
  /**
   * The centre of every cloth triangle collides with mesh colliders as the vertices do, the force
   * shared among its corners. It keeps a collider out of the middle of a triangle (a knee through
   * stretched cloth, a hand between the vertices of a skirt blown onto it), at one more lookup per
   * triangle. With the samples this much closer together the colliders need about half the
   * margin they need without it, and should get no more: where two parts of a collider come
   * closer than their margins, the cloth on one stands in the way of the other, which then
   * pushes it along (see docs/notes.md).
   */
  triangleContact?: boolean;
}

export const DEFAULT_PARAMS: SolverParams = {
  dt: 1 / 300,
  iterations: 15,
  gravity: [0, -9.81, 0],
  damping: 0,
  velocitySmoothing: 0,
  wind: [0, 0, 0],
  windDrag: 0.1,
  contactRadius: 0.002,
  contactStiffness: 1000,
  frictionEps: 0.01,
  selfContact: true,
  selfContactRadius: 0.002,
  selfContactStiffness: 1000,
  selfContactQueryRadius: 0,
  selfContactTruncation: true,
};

export const MAX_COLLIDERS = 8;

/**
 * The learned optimizer has no line search, and now and then (a collider hitting the cloth faster
 * than the cloth can get out of the way, say) its step scale runs away within a substep. A substep
 * whose last gradient rms is more than this many times its smallest one is taken to have diverged:
 * it ends at the candidate with the smallest gradient instead, and the step scale starts over.
 */
export const DIVERGENCE_GUARD = 3;

export const enum ColliderKind {
  None = 0,
  Sphere = 1,
  Plane = 2,
}

/**
 * Flat collider record shared by the CPU and GPU solvers.
 * Sphere: `a` is the centre, `r` the radius. Plane: `a` is the unit normal, `r` the offset (dot(n, x) = r).
 * `motion` is how far the collider moves during the current substep; it drives friction.
 */
export interface ColliderData {
  kind: ColliderKind;
  a: Vec3;
  r: number;
  motion: Vec3;
}

export interface SolverBackend {
  readonly kind: 'webgpu' | 'cpu';
  readonly vertexCount: number;
  /** Cloth-cloth contact pairs currently tracked. */
  readonly contacts: { count: number; queryRadius: number };
  /** Advance one substep with the given parameters and colliders. */
  step(params: SolverParams, material: Material, colliders: ColliderData[], body?: BodyFrame): void;
  /** Latest positions (xyz per vertex). Resolves once all queued steps have finished. */
  readPositions(): Promise<Float32Array>;
  /** Overwrite pin targets (xyz per vertex; only pinned vertices are read). */
  setPinTargets(targets: Float32Array): void;
  /** Reset positions to the given state, at rest unless velocities are given, with fresh optimizer history. */
  reset(positions: Float32Array, velocities?: Float32Array): void;
  dispose(): void;
}

/**
 * Lowest log step scale (as in the reference since its commit d858433). The network lowers the
 * scale by up to 3 per iteration; in float32 exp() of it reaches zero below about -87, after
 * which the cloth cannot move and the features that divide by the scale lose their meaning.
 */
export const MIN_LOG_SCALE = -20;

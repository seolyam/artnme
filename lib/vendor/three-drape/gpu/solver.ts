import type { ClothModel } from '../model';
import type { OptimizerWeights } from '../weights';
import { START_ROUNDS, contactSettings, edgeLengths, stepScaleCap } from '../contact';
import { bodyReach, type BodyFrame, type BodyMesh } from '../body';
import { bodyQueryShader } from './bodyShaders';
import {
  blockPrefixShader, blockSumShader, compactShader, contactGatherShader, contactLayout, gridBuildShader,
  carryShader, pairForceShader, pairPlaneShader, pairSettleShader, queryShader, truncateShader, type ContactLayout,
  CELLS_PER_REACH, REFRESH_ARGS, REFRESH_BYTES, gridClearShader, refreshArgs, refreshPairsShader, refreshShader, snapshotShader,
} from './contactShaders';
import {
  ColliderKind, MAX_COLLIDERS,
  type ColliderData, type Material, type SolverBackend, type SolverParams,
} from '../types';
import {
  DENSE_OUTPUTS, DENSE_TILE, PARAMS_BYTES, POOL_BINS, STAT_PARTS, WORKGROUP,
  applyShader, beginShader, keepShader, denseShader, directionShader, elementShader, encodeShader, finishShader, gatherShader,
  gradientShader, normShader, poolMeanShader, poolShader, prepareShader, reduceShader, rmsShader,
  scaleHiddenShader, scaleShader, smoothShader,
  type DenseLayer, type WeightOffsets,
} from './shaders';

/**
 * Repack the PyTorch tensors for the shaders: dense layers as 4x4 blocks (`mats`), everything else
 * as vec4 rows (`vecs`). Offsets are in mat4x4 and vec4 units.
 */
/** IEEE half-precision bits of each value (round to nearest; overflow becomes infinity). */
export function toHalf(values: Float32Array): Uint16Array {
  const out = new Uint16Array(values.length);
  const bits = new Uint32Array(values.buffer, values.byteOffset, values.length);
  for (let i = 0; i < values.length; i++) {
    const x = bits[i];
    const sign = (x >>> 16) & 0x8000;
    const exponent = ((x >>> 23) & 0xff) - 112; // rebased from 127 to 15
    const mantissa = x & 0x7fffff;
    if (exponent >= 31) out[i] = sign | 0x7c00;
    else if (exponent <= 0) out[i] = exponent < -10 ? sign : sign | ((((mantissa | 0x800000) >> (1 - exponent)) + 0x1000) >> 13);
    else out[i] = (sign | (exponent << 10) | (mantissa >> 13)) + ((mantissa >> 12) & 1); // a carry rolls into the exponent
  }
  return out;
}

export function packWeights(weights: OptimizerWeights): { mats: Float32Array; vecs: Float32Array; offsets: WeightOffsets } {
  const t = (name: string) => weights.tensors[name].data;
  const packer = (unit: number) => {
    const chunks: Float32Array[] = [];
    let cursor = 0;
    return {
      push(data: Float32Array) {
        const at = cursor / unit;
        chunks.push(data);
        cursor += data.length;
        return at;
      },
      finish() {
        const data = new Float32Array(cursor);
        let at = 0;
        for (const chunk of chunks) {
          data.set(chunk, at);
          at += chunk.length;
        }
        return data;
      },
    };
  };
  const vecs = packer(4), mats = packer(16);
  /** Row-major matrix with each row padded to a multiple of four columns. */
  const rows = (name: string, outSize: number, inSize: number) => {
    const padded = Math.ceil(inSize / 4) * 4;
    const data = new Float32Array(outSize * padded);
    const source = t(name);
    for (let n = 0; n < outSize; n++) data.set(source.subarray(n * inSize, (n + 1) * inSize), n * padded);
    return vecs.push(data);
  };
  const vector = (name: string) => {
    const source = t(name);
    const data = new Float32Array(Math.ceil(source.length / 4) * 4);
    data.set(source);
    return vecs.push(data);
  };
  /** Column-major 4x4 blocks: block (m, k) maps input quad k to output quad m. */
  const blocks = (name: string, outSize: number, inSize: number) => {
    const outQuads = outSize / 4, inQuads = inSize / 4;
    const data = new Float32Array(outQuads * inQuads * 16);
    const source = t(name);
    for (let m = 0; m < outQuads; m++) {
      for (let k = 0; k < inQuads; k++) {
        for (let column = 0; column < 4; column++) {
          for (let row = 0; row < 4; row++) {
            data[(m * inQuads + k) * 16 + column * 4 + row] = source[(4 * m + row) * inSize + 4 * k + column];
          }
        }
      }
    }
    return mats.push(data);
  };
  const W = weights.width;
  const offsets: WeightOffsets = {
    quads: W / 4,
    vecs: {
      w1: rows('input_encoder.0.weight', W, 9), b1: vector('input_encoder.0.bias'),
      b2: vector('input_encoder.2.bias'),
      n1g: vector('blocks.0.norm1.weight'), n1b: vector('blocks.0.norm1.bias'),
      bp: vector('blocks.0.projection.bias'),
      n2g: vector('blocks.0.norm2.weight'), n2b: vector('blocks.0.norm2.bias'),
      b3: vector('blocks.0.mlp.0.bias'), b4: vector('blocks.0.mlp.2.bias'),
      ong: vector('output_norm.weight'), onb: vector('output_norm.bias'),
      bd1: vector('direction_head.0.bias'),
      d2: rows('direction_head.2.weight', 3, W), bd2: vector('direction_head.2.bias'),
      bs1: vector('scale_head.0.bias'),
      s2: rows('scale_head.2.weight', 3, W), bs2: vector('scale_head.2.bias'),
    },
    mats: {
      w2: blocks('input_encoder.2.weight', W, W),
      p: blocks('blocks.0.projection.weight', W, W),
      w3: blocks('blocks.0.mlp.0.weight', 4 * W, W),
      w4: blocks('blocks.0.mlp.2.weight', W, 4 * W),
      d1: blocks('direction_head.0.weight', W, W),
      s1: blocks('scale_head.0.weight', W, W),
    },
  };
  return { mats: mats.finish(), vecs: vecs.finish(), offsets };
}

function toVec4(xyz: ArrayLike<number>): Float32Array {
  const count = xyz.length / 3;
  const out = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    out[4 * i] = xyz[3 * i];
    out[4 * i + 1] = xyz[3 * i + 1];
    out[4 * i + 2] = xyz[3 * i + 2];
  }
  return out;
}

/** `bound` lists the storage buffers at bindings 1, 2, ...; binding 0 is the Params uniform if the shader reads it. */
type Stage = {
  pipeline: GPUComputePipeline; bound: string[]; bindGroup: GPUBindGroup; groups: [number, number]; params: boolean;
};

/** Buffers that grow with the number of contact pairs; stages bound to them are rebound on growth. */
const PAIR_BUFFERS = ['pairs', 'pairOut', 'scratch', 'pairsOld', 'pairSlide', 'pairCarried'];
/** Buffers holding the mesh colliders; they are reallocated when a larger collider arrives. */
const BODY_BUFFERS = ['bodyFrom', 'bodyTo', 'bodyFaces', 'bodyNodes', 'bodyNodes1'];
/** WebGPU's default limit on workgroups per dispatch, times the workgroup size. */
const MAX_PAIRS = 65535 * WORKGROUP;
/** Passes a substep can time while profiling (8 detections, then 10 iterations with one each, come to about 120). */
const TIMED_PASSES = 256;
/** The contact grids' cells assume no edge is longer than this multiple of the longest rest edge ... */
const STRETCH_MARGIN = 1.25;
/** ... or of the longest edge seen in the last read-back, whichever is larger. */
const OBSERVED_MARGIN = 1.1;

export class GpuSolver implements SolverBackend {
  readonly kind = 'webgpu' as const;
  readonly vertexCount: number;
  /** Whether the network runs in float16. */
  readonly half: boolean;
  private buffers: Record<string, GPUBuffer> = {};
  /** Stages run once per substep, before and after the optimizer loop, and the loop body itself. */
  private prepare!: Stage;
  private finish!: Stage;
  private begin!: Stage;
  private smooth!: Stage;
  /** Energy gradient at the candidate, then the learned optimizer up to the proposed update. */
  private physics: Stage[] = [];
  private network: Stage[] = [];
  /**
   * Cloth-cloth contact. Detection (at the start of a substep and again when a vertex reaches its
   * budget, see `refreshShader`): build the hash grids, find the pairs,
   * pack them. Then per-pair stages, dispatched indirectly over the pair count the GPU found, and
   * per-vertex gathers.
   */
  private detection: Stage[] = [];
  private pairForce!: Stage;
  /**
   * Sticking friction between cloth and cloth: each pair carries a slide from substep to substep.
   * `carry` hands the slides on to the pairs of a new detection, `pairSettle` updates them at the
   * end of the substep. `slidesKept`: whether the slides on the GPU belong to the last substep.
   */
  private carry!: Stage;
  private pairSettle!: Stage;
  private slidesKept = false;
  private contactGather!: Stage;
  private planeIteration!: Stage;
  private truncatePrepare!: Stage;
  /** Detecting again within a substep, see `refreshShader`. */
  private refresh!: Stage;
  private refreshPairs!: Stage;
  private snapshot!: Stage[];
  private gridClear!: Stage;
  private refreshOn!: Uint32Array<ArrayBuffer>;
  private truncateIteration!: Stage;
  /** Mesh colliders: the per-vertex closest-point query, and which collider state the GPU holds. */
  private bodyQuery!: Stage;
  private bodyMesh: BodyMesh | null = null;
  private bodyVersion = -1;
  /** Which of the two pose buffers holds the collider's newest pose (see `uploadBody`). */
  private bodyLatest = 1;
  private bodyScratch = new ArrayBuffer(0);
  private layout!: ContactLayout;
  private pairCapacity = 0;
  /** Pairs a row can hold while they are being collected. */
  private rowCapacity = 0;
  /** Pair slots the last read-back detection needed (each pair takes two), and its longest row. */
  private wanted = 0;
  private longestRow = 0;
  private contactOn = false;
  private queryRadius = 0;
  private meanEdge: number;
  private longestRest: number;
  private longestSeen = 0;
  /** The readback of the state as it is now, if one was asked for: finished or still under way. */
  private latest: Promise<Float32Array> | null = null;
  /** Staging buffers not in use. A readback takes one, so several can be under way at once. */
  private staging: GPUBuffer[] = [];
  private stagingMade: GPUBuffer[] = [];
  /** Counts resets: a readback begun before one says nothing about the cloth after it. */
  private epoch = 0;
  private paramsData = new ArrayBuffer(PARAMS_BYTES);
  private vstatic: Float32Array;
  private adjacencyOffsets: number[];
  private readChain: Promise<unknown> = Promise.resolve();
  private disposed = false;
  /**
   * For measuring (needs a device with the timestamp-query feature): while `profiling` is set, a
   * substep is encoded as one compute pass per group of stages, each timed on the GPU, and
   * `profile` adds up their milliseconds by name over `profile.substeps` substeps. The passes
   * themselves cost a little, so read the shares, not the total.
   */
  profiling = false;
  profile: Record<string, number> = { substeps: 0 };
  private timing?: { set: GPUQuerySet; resolved: GPUBuffer; free: GPUBuffer[]; made: GPUBuffer[] };
  /** Detections run since the solver was made, as of the last readback (see `blockPrefixShader`). */
  detections = 0;
  /** Vertices that had reached their budget when a detection within a substep was asked for, summed likewise. */
  reached = 0;

  /**
   * `half` stores the network's activations and dense weights as float16 (see shaders.ts). It
   * needs a device created with the shader-f16 feature and defaults to using it when it is there.
   */
  constructor(private device: GPUDevice, private model: ClothModel, private weights: OptimizerWeights,
              positions: Float32Array, half = device.features.has('shader-f16')) {
    if (half && !device.features.has('shader-f16')) throw new Error('three-drape: float16 needs a device with the shader-f16 feature');
    this.half = half;
    const n = (this.vertexCount = model.vertexCount);
    const lengths = edgeLengths(model);
    this.meanEdge = lengths.mean;
    this.longestRest = lengths.longest;
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const create = (name: string, data: Float32Array | Uint32Array | Uint16Array | number, usage = storage) => {
      const size = typeof data === 'number' ? data : data.byteLength;
      const buffer = device.createBuffer({ label: `drape-${name}`, size: Math.max(16, Math.ceil(size / 4) * 4), usage });
      if (typeof data !== 'number') device.queue.writeBuffer(buffer, 0, data as GPUAllowSharedBufferSource);
      this.buffers[name] = buffer;
      return buffer;
    };

    // Per-vertex statics: (pin target xyz, pinned flag), (rest area, 0, 0, 0).
    this.vstatic = new Float32Array(n * 8);
    for (let v = 0; v < n; v++) {
      this.vstatic.set([positions[3 * v], positions[3 * v + 1], positions[3 * v + 2], model.pinned[v]], 8 * v);
      this.vstatic[8 * v + 4] = model.vertexArea[v];
    }

    const faceData = new ArrayBuffer(model.faceCount * 48);
    const faceInts = new Uint32Array(faceData), faceFloats = new Float32Array(faceData);
    for (let f = 0; f < model.faceCount; f++) {
      faceInts.set(model.faces.subarray(3 * f, 3 * f + 3), 12 * f);
      faceFloats.set(model.dmInverse.subarray(4 * f, 4 * f + 4), 12 * f + 4);
      faceFloats[12 * f + 8] = model.faceArea[f];
    }
    const hingeData = new ArrayBuffer(Math.max(model.hingeCount, 1) * 32);
    const hingeInts = new Uint32Array(hingeData), hingeFloats = new Float32Array(hingeData);
    for (let h = 0; h < model.hingeCount; h++) {
      hingeInts.set(model.hinges.subarray(4 * h, 4 * h + 4), 8 * h);
      hingeFloats[8 * h + 4] = model.hingeLength[h];
    }

    // One u32 buffer for all CSR tables; Params carries where each one starts.
    const edgeCount = model.edges.length / 2;
    const edgeOffsets = new Uint32Array(n + 1);
    for (let i = 0; i < model.edges.length; i++) edgeOffsets[model.edges[i] + 1]++;
    for (let v = 0; v < n; v++) edgeOffsets[v + 1] += edgeOffsets[v];
    const edgeCursor = edgeOffsets.slice(0, n);
    const vertexEdges = new Uint32Array(model.edges.length); // edge * 2 + end
    for (let i = 0; i < model.edges.length; i++) vertexEdges[edgeCursor[model.edges[i]]++] = i;
    const tables = [
      model.vertexFaceOffsets, model.vertexHingeOffsets, model.neighborOffsets,
      model.vertexFaces, model.vertexHinges, model.neighbors, edgeOffsets, vertexEdges,
    ];
    const adjacency = new Uint32Array(tables.reduce((sum, table) => sum + table.length, 0));
    this.adjacencyOffsets = [];
    let at = 0;
    for (const table of tables) {
      this.adjacencyOffsets.push(at);
      adjacency.set(table, at);
      at += table.length;
    }

    const packed = packWeights(weights);
    const vec4Bytes = n * 16;
    create('params', PARAMS_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    create('pos', toVec4(positions));
    for (const name of ['vel', 'rawVel', 'inertial', 'cand', 'raw', 'lastGradient', 'lastUpdate', 'direction', 'proposed']) {
      create(name, vec4Bytes);
    }
    create('vstatic', this.vstatic);
    create('faces', new Uint32Array(faceData));
    create('hinges', new Uint32Array(hingeData));
    create('adj', adjacency);
    create('elem', (3 * model.faceCount + 4 * model.hingeCount) * 16);
    create('stat', STAT_PARTS * 16);
    create('glob', new Float32Array(16));
    create('best', vec4Bytes);
    create('mats', half ? toHalf(packed.mats) : packed.mats);
    create('vecs', packed.vecs);
    // Activations, Q vec4 per vertex (four times that for the MLP's hidden layer); Q = 24 for the pretrained network. Dense layers work on tiles
    // of four vertices, so the vertex count is padded to a multiple of four.
    const padded = Math.ceil(n / DENSE_TILE) * DENSE_TILE;
    const actBytes = half ? 8 : 16, Q = weights.width / 4;
    for (const name of ['encoded', 'h0', 'normed', 'mean', 'residual', 'mlpIn', 'mlpOut', 'outNorm', 'head']) {
      create(name, padded * Q * actBytes);
    }
    create('mlpHidden', padded * 4 * Q * actBytes);
    create('pool', POOL_BINS * Q * 16);
    create('pooled', Q * 16);
    create('scaleHidden', Q * 16);
    const layout = (this.layout = contactLayout(model, this.adjacencyOffsets[6], this.adjacencyOffsets[7]));
    const { rows } = layout;
    create('edges', edgeCount ? model.edges : 8);
    create('heads', (layout.tables[0] + layout.tables[1]) * 4);
    create('cells', (model.faceCount + edgeCount) * 32); // cell and link, bounding ball
    create('counts', rows * 4);
    create('blocks', layout.blocks * 8);
    create('rows', (rows + 1) * 4);
    create('rowsOld', (rows + 1) * 4);
    create('cinfo', 32, storage | GPUBufferUsage.INDIRECT);
    create('reference', n * 16); // where the cloth was when its pairs were detected
    create('refresh', REFRESH_BYTES, storage | GPUBufferUsage.INDIRECT); // see refreshShader
    create('bodyContact', (n + model.faceCount) * 64); // per vertex, then per face: the mesh collider's contact plane (3 rows), the slide carried on (1, vertices)
    for (const name of BODY_BUFFERS) create(name, 64);
    this.writeLogScale();

    const perVertex: [number, number] = [Math.ceil(n / WORKGROUP), 1];
    const once: [number, number] = [1, 1];
    const stage = (name: string, code: string, bound: string[], groups: [number, number]): Stage => {
      const module = device.createShaderModule({ label: `drape-${name}`, code });
      const pipeline = device.createComputePipeline({
        label: `drape-${name}`, layout: 'auto', compute: { module, entryPoint: 'main' },
      });
      // With an automatic layout, a binding the shader never reads does not exist.
      const made: Stage = { pipeline, bound, bindGroup: null as unknown as GPUBindGroup, groups, params: /\bparams\./.test(code) };
      if (!bound.some((key) => PAIR_BUFFERS.includes(key))) this.bind(made);
      return made;
    };
    const o = packed.offsets;
    const dense = (name: string, input: string, output: string, layer: Omit<DenseLayer, 'residual' | 'half'>, residual?: string) =>
      stage(name, denseShader({ ...layer, residual: residual !== undefined, half }),
        [input, 'mats', 'vecs', output, ...(residual ? [residual] : [])],
        [Math.ceil(padded / DENSE_TILE / 16), Math.ceil(layer.outQuads / DENSE_OUTPUTS / 4)]);
    const norm = (name: string, input: string, output: string, gamma: number, beta: number) =>
      stage(name, normShader(gamma, beta, half, Q), [input, 'vecs', output], perVertex);

    this.prepare = stage('prepare', prepareShader, ['pos', 'vel', 'vstatic', 'adj', 'faces', 'inertial', 'proposed', 'bodyContact'], perVertex);
    this.finish = stage('finish', finishShader, ['cand', 'pos', 'rawVel', 'glob', 'best', 'bodyContact'], perVertex);
    this.begin = stage('begin', beginShader, ['glob'], once);
    this.smooth = stage('smooth', smoothShader, ['rawVel', 'adj', 'vstatic', 'vel'], perVertex);
    this.physics = [
      stage('element', elementShader, ['cand', 'faces', 'hinges', 'elem', 'pos', 'bodyContact'],
        [Math.ceil(Math.max(model.faceCount, model.hingeCount) / WORKGROUP), 1]),
      stage('gradient', gradientShader, ['cand', 'inertial', 'pos', 'vstatic', 'adj', 'elem', 'raw', 'bodyContact'], perVertex),
    ];
    this.bodyQuery = stage('bodyQuery', bodyQueryShader, ['pos', ...BODY_BUFFERS, 'bodyContact', 'faces'],
      [Math.ceil((n + model.faceCount) / WORKGROUP), 1]);
    this.network = [
      stage('reduce', reduceShader, ['raw', 'stat'], once),
      stage('rms', rmsShader, ['stat', 'glob'], once),
      stage('keep', keepShader, ['glob', 'cand', 'best'], perVertex),
      // Learned optimizer.
      stage('encode', encodeShader(o, half), ['raw', 'lastGradient', 'lastUpdate', 'glob', 'vecs', 'encoded'], perVertex),
      dense('encoder2', 'encoded', 'h0', { inQuads: Q, outQuads: Q, mat: o.mats.w2, bias: o.vecs.b2, activation: 'none' }),
      norm('norm1', 'h0', 'normed', o.vecs.n1g, o.vecs.n1b),
      stage('gather', gatherShader(half, Q), ['normed', 'adj', 'mean'], [Math.ceil(n / WORKGROUP), Q]),
      dense('projection', 'mean', 'residual', { inQuads: Q, outQuads: Q, mat: o.mats.p, bias: o.vecs.bp, activation: 'none' }, 'h0'),
      norm('norm2', 'residual', 'mlpIn', o.vecs.n2g, o.vecs.n2b),
      dense('mlp1', 'mlpIn', 'mlpHidden', { inQuads: Q, outQuads: 4 * Q, mat: o.mats.w3, bias: o.vecs.b3, activation: 'gelu' }),
      dense('mlp2', 'mlpHidden', 'mlpOut', { inQuads: 4 * Q, outQuads: Q, mat: o.mats.w4, bias: o.vecs.b4, activation: 'none' }, 'residual'),
      norm('outputNorm', 'mlpOut', 'outNorm', o.vecs.ong, o.vecs.onb),
      dense('direction1', 'outNorm', 'head', { inQuads: Q, outQuads: Q, mat: o.mats.d1, bias: o.vecs.bd1, activation: 'silu' }),
      stage('direction2', directionShader(o, half), ['head', 'vecs', 'direction'], perVertex),
      stage('pool', poolShader(half, Q), ['outNorm', 'pool'], [Q, 1]),
      stage('poolMean', poolMeanShader(Q), ['pool', 'pooled'], once),
      stage('scaleHidden', scaleHiddenShader(o, half), ['pooled', 'mats', 'vecs', 'scaleHidden'], once),
      stage('scale', scaleShader(o), ['scaleHidden', 'vecs', 'glob'], once),
      stage('apply', applyShader, ['direction', 'glob', 'vstatic', 'raw', 'cand', 'proposed', 'lastGradient'], perVertex),
    ];
    // The bindings below are listed in binding order; a gap in a shader's numbering is not allowed.
    const perRow: [number, number] = [Math.ceil(rows / WORKGROUP), 1];
    const grid = ['reference', 'faces', 'edges'];
    this.detection = [
      stage('gridBuild', gridBuildShader(layout), [...grid, 'heads', 'cells'], perRow),
      stage('query', queryShader(layout), [...grid, 'heads', 'cells', 'adj', 'counts', 'scratch'], perRow),
      stage('blockSum', blockSumShader(layout), ['counts', 'blocks'], [Math.ceil(layout.blocks / WORKGROUP), 1]),
      stage('blockPrefix', blockPrefixShader(layout), ['blocks', 'rows', 'cinfo', 'pairs'], once),
      stage('compact', compactShader(layout), ['counts', 'blocks', 'scratch', 'faces', 'edges', 'rows', 'pairs'], perRow),
    ];
    this.carry = stage('carry', carryShader(layout), ['rows', 'pairs', 'rowsOld', 'pairsOld', 'pairSlide', 'pairCarried'], perRow);
    this.pairForce = stage('pairForce', pairForceShader(layout), ['cand', 'pos', 'pairs', 'pairCarried', 'pairOut'], once);
    this.pairSettle = stage('pairSettle', pairSettleShader(layout), ['cand', 'pos', 'pairs', 'pairCarried', 'glob', 'pairSlide'], once);
    this.contactGather = stage('contactGather', contactGatherShader(layout), ['adj', 'rows', 'pairOut', 'vstatic', 'raw'], perVertex);
    this.planeIteration = stage('planeIteration', pairPlaneShader(layout), ['cand', 'proposed', 'pairs', 'pairOut'], once);
    this.truncatePrepare = stage('truncatePrepare', truncateShader(layout, true),
      ['reference', 'proposed', 'adj', 'rows', 'pairOut', 'cand'], perVertex);
    this.truncateIteration = stage('truncateIteration', truncateShader(layout, false),
      ['reference', 'proposed', 'adj', 'rows', 'pairOut', 'cand', 'lastUpdate', 'vstatic'], perVertex);
    this.refresh = stage('refresh', refreshShader(layout), ['cand', 'refresh', 'cinfo'], once);
    this.refreshPairs = stage('refreshPairs', refreshPairsShader, ['cinfo', 'refresh'], once);
    this.snapshot = [
      stage('snapshotStart', snapshotShader(false), ['cand', 'proposed', 'reference'], perVertex),
      stage('snapshotIteration', snapshotShader(true), ['cand', 'proposed', 'reference', 'lastUpdate'], perVertex),
    ];
    this.gridClear = stage('gridClear', gridClearShader, ['heads', 'counts'], once);
    this.refreshOn = refreshArgs(layout);
    this.growPairs(Math.max(8 * rows, 16384), 64);
  }

  private bind(stage: Stage) {
    const entries = stage.bound.map((key, index) => ({ binding: index + 1, resource: { buffer: this.buffers[key] } }));
    if (stage.params) entries.unshift({ binding: 0, resource: { buffer: this.buffers.params } });
    stage.bindGroup = this.device.createBindGroup({ layout: stage.pipeline.getBindGroupLayout(0), entries });
  }

  /**
   * (Re)allocate the pair buffers for at least `count` pair slots and `perRow` pairs per row, and
   * rebind the stages that use them. Their contents are rebuilt by the next substep's detection.
   */
  private growPairs(count: number, perRow: number) {
    count = Math.min(count, MAX_PAIRS);
    if (count <= this.pairCapacity && perRow <= this.rowCapacity) return;
    const grown = (from: number, to: number) => {
      let capacity = Math.max(from, 16);
      while (capacity < to) capacity *= 2;
      return capacity;
    };
    this.pairCapacity = Math.min(grown(this.pairCapacity, count), MAX_PAIRS);
    this.rowCapacity = grown(this.rowCapacity, perRow);
    const sizes: Record<string, number> = {
      pairs: this.pairCapacity * 16, pairOut: this.pairCapacity * 32, scratch: this.layout.rows * this.rowCapacity * 4,
      pairsOld: this.pairCapacity * 16, pairSlide: this.pairCapacity * 16, pairCarried: this.pairCapacity * 16,
    };
    // The new buffers are empty: the slides the pairs carried are gone with the old ones.
    this.slidesKept = false;
    for (const name of PAIR_BUFFERS) {
      this.buffers[name]?.destroy();
      this.buffers[name] = this.device.createBuffer({
        label: `drape-${name}`, size: sizes[name], usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
    }
    for (const stage of [...this.detection, this.carry, this.pairForce, this.pairSettle, this.contactGather,
      this.planeIteration, this.truncatePrepare, this.truncateIteration]) {
      if (stage.bound.some((key) => PAIR_BUFFERS.includes(key))) this.bind(stage);
    }
  }

  /** Bring the GPU's copy of the mesh colliders up to date with `frame`. */
  private uploadBody(frame: BodyFrame) {
    const { body } = frame;
    const { queue } = this.device;
    if (body !== this.bodyMesh) {
      const sizes: Record<string, number> = {
        bodyFrom: body.vertexCount * 16, bodyTo: body.vertexCount * 16,
        bodyFaces: (body.faces.length / 3) * 16, bodyNodes: body.nodeCount * 32, bodyNodes1: body.nodeCount * 32,
      };
      let grown = false;
      for (const name of BODY_BUFFERS) {
        if (this.buffers[name].size >= sizes[name]) continue;
        this.buffers[name].destroy();
        this.buffers[name] = this.device.createBuffer({
          label: `drape-${name}`, size: sizes[name], usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        grown = true;
      }
      if (grown) this.bind(this.bodyQuery);
      const faces = new Uint32Array((body.faces.length / 3) * 4);
      for (let t = 0; t < body.faces.length / 3; t++) faces.set(body.faces.subarray(3 * t, 3 * t + 3), 4 * t);
      queue.writeBuffer(this.buffers.bodyFaces, 0, faces);
      this.bodyMesh = body;
      this.bodyVersion = -1;
    }
    if (body.version === this.bodyVersion) return;
    // There are two buffers per pose. When the collider was sampled frame after frame, this
    // frame's start pose is already in the newer one and only the end pose is written, over the
    // older one: half the bytes of writing both, which was most of the collider's cost per frame.
    const chained = body.chained && this.bodyVersion >= 0 && body.version === this.bodyVersion + 1;
    this.bodyVersion = body.version;
    const write = (pose: number, slot: number) => {
      // Plain loops into reused buffers: this runs every frame over the whole collider.
      const nodeBytes = body.nodeCount * 32, vertexBytes = body.vertexCount * 16;
      if (this.bodyScratch.byteLength < Math.max(nodeBytes, vertexBytes)) {
        this.bodyScratch = new ArrayBuffer(Math.max(nodeBytes, vertexBytes));
      }
      const floats = new Float32Array(this.bodyScratch), words = new Uint32Array(this.bodyScratch);
      const source = body.boxes, links = body.links, nodeMargins = body.nodeMargins;
      for (let node = 0, o = 8 * pose; node < body.nodeCount; node++, o += 16) {
        const n = 8 * node;
        floats[n] = source[o]; floats[n + 1] = source[o + 1]; floats[n + 2] = source[o + 2];
        floats[n + 4] = source[o + 4]; floats[n + 5] = source[o + 5]; floats[n + 6] = source[o + 6];
        // Leaves hold a handful of triangles: the count shares a word with the first index.
        words[n + 3] = links[2 * node] | (links[2 * node + 1] << 24);
        floats[n + 7] = nodeMargins[node];
      }
      queue.writeBuffer(this.buffers[slot ? 'bodyNodes1' : 'bodyNodes'], 0, this.bodyScratch, 0, nodeBytes);
      const positions = pose ? frame.to : frame.from, margins = body.margins;
      for (let v = 0; v < body.vertexCount; v++) {
        floats[4 * v] = positions[3 * v]; floats[4 * v + 1] = positions[3 * v + 1]; floats[4 * v + 2] = positions[3 * v + 2];
        floats[4 * v + 3] = margins[v];
      }
      queue.writeBuffer(this.buffers[slot ? 'bodyTo' : 'bodyFrom'], 0, this.bodyScratch, 0, vertexBytes);
    };
    if (chained) {
      this.bodyLatest = 1 - this.bodyLatest;
      write(1, this.bodyLatest);
    } else {
      write(0, 0);
      write(1, 1);
      this.bodyLatest = 1;
    }
  }

  /** Pairs found by the detection of the last substep that was read back (see `readPositions`). */
  get contacts() {
    return { count: this.contactOn ? this.wanted / 2 : 0, queryRadius: this.queryRadius };
  }

  /** Resolves with any shader compilation or validation error raised while building the pipelines. */
  static async create(device: GPUDevice, model: ClothModel, weights: OptimizerWeights, positions: Float32Array,
                      half?: boolean) {
    device.pushErrorScope('validation');
    const solver = new GpuSolver(device, model, weights, positions, half);
    const error = await device.popErrorScope();
    if (error) {
      solver.dispose();
      throw new Error(`three-drape: WebGPU setup failed: ${error.message}`);
    }
    return solver;
  }

  private writeLogScale() {
    const log = Math.log(this.weights.initialScale);
    this.device.queue.writeBuffer(this.buffers.glob, 0, new Float32Array([1e30, 0, 0, 0, log, log, log, 0, 1e30, log, 0, 0]));
  }

  private writeParams(params: SolverParams, material: Material, colliders: ColliderData[], frame?: BodyFrame) {
    if (colliders.length > MAX_COLLIDERS) throw new Error(`three-drape: at most ${MAX_COLLIDERS} colliders are supported`);
    const f = new Float32Array(this.paramsData), u = new Uint32Array(this.paramsData);
    const { model } = this;
    const settings = contactSettings(this.meanEdge, params.selfContactQueryRadius, params.selfContactRadius);
    const longest = Math.max(STRETCH_MARGIN * this.longestRest, OBSERVED_MARGIN * this.longestSeen);
    this.queryRadius = settings.radius;
    this.contactOn = params.selfContact;
    const mu = material.stretchStiffness;
    const bulk = material.areaStiffness + material.stretchStiffness;
    f.set([...params.gravity, params.velocitySmoothing, ...params.wind, params.windDrag], 0);
    f.set([
      params.dt, params.damping ? Math.exp(-params.damping * params.dt) : 1, material.density, mu,
      bulk, (bulk * (1e-10 - 1) - mu) / 2e-10, material.bendStiffness, material.friction,
      params.contactRadius, params.contactStiffness, params.frictionEps * params.dt, model.freeCount,
      params.selfContactRadius, params.selfContactStiffness, settings.floor, params.selfContactTruncation ? 1 : 0,
      // The cells of the contact grids, and how far a row looks for the centres of its pairs
      // (see queryShader), with room for rounding.
      settings.radius, CELLS_PER_REACH / ((settings.radius + 0.5 * longest) * 1.001), (settings.radius + 0.5 * longest) * 1.001,
      settings.rings,
      frame?.start ?? 0, frame?.end ?? 0, frame ? bodyReach(params.contactRadius, frame.travel, frame.body.maxMargin) : 0, frame ? 2 - this.bodyLatest : 0,
      params.adaptiveStart ? Math.hypot(...params.gravity) * params.dt * params.dt : 0, params.frictionStick ? 1 : 0,
      stepScaleCap(params.selfContact, settings.budget, this.meanEdge, params.selfContactQueryRadius, params.selfContactRadius), params.triangleContact ? 1 : 0,
    ], 8);
    u.set([
      model.vertexCount, model.faceCount, model.hingeCount, colliders.length, ...this.adjacencyOffsets.slice(0, 6),
      params.selfContact ? 1 : 0, this.rowCapacity,
    ], 36);
    for (let c = 0; c < MAX_COLLIDERS; c++) {
      const collider = colliders[c];
      f.set(collider
        ? [...collider.a, collider.r, ...collider.motion, collider.kind]
        : [0, 0, 0, 0, 0, 0, 0, ColliderKind.None], 48 + 8 * c);
    }
    this.device.queue.writeBuffer(this.buffers.params, 0, this.paramsData);
  }

  /** One substep. Everything runs on the GPU; nothing is read back. */
  step(params: SolverParams, material: Material, colliders: ColliderData[], frame?: BodyFrame) {
    if (frame && !frame.body.nodeCount) frame = undefined;
    // Pairs that did not fit were dropped by the last detection; make room for the next one.
    this.growPairs(this.wanted / 0.7, this.longestRow / 0.7);
    if (frame) this.uploadBody(frame);
    this.writeParams(params, material, colliders, frame);
    const contact = params.selfContact;
    const sticking = contact && !!params.frictionStick && params.selfContactStiffness !== 0;
    const encoder = this.device.createCommandEncoder();
    // The candidate starts where the cloth is, and the first detection of the substep is due.
    encoder.copyBufferToBuffer(this.buffers.pos, 0, this.buffers.cand, 0, this.buffers.pos.size);
    if (contact) this.device.queue.writeBuffer(this.buffers.refresh, 0, this.refreshOn);
    if (sticking) {
      // The pair list as it is before this substep's detections, for `carry` to look pairs up in.
      const { pairs, pairsOld, rows, rowsOld } = this.buffers;
      if (this.slidesKept) {
        encoder.copyBufferToBuffer(pairs, 0, pairsOld, 0, pairs.size);
        encoder.copyBufferToBuffer(rows, 0, rowsOld, 0, rows.size);
      } else {
        encoder.clearBuffer(rowsOld); // no old pairs: nothing is carried
      }
    }
    this.slidesKept = sticking;
    const timing = this.profiling ? this.timer() : undefined;
    const timed: string[] = [];
    const begin = (name: string) => {
      const k = timed.length;
      if (!timing || k >= TIMED_PASSES) return encoder.beginComputePass();
      timed.push(name);
      return encoder.beginComputePass({ timestampWrites: { querySet: timing.set, beginningOfPassWriteIndex: 2 * k, endOfPassWriteIndex: 2 * k + 1 } });
    };
    let pass = begin('begin');
    /** While profiling: what follows is timed under `name`. */
    const section = (name: string) => {
      if (!timing) return;
      pass.end();
      pass = begin(name);
    };
    const run = (stage: Stage) => {
      pass.setPipeline(stage.pipeline);
      pass.setBindGroup(0, stage.bindGroup);
      pass.dispatchWorkgroups(stage.groups[0], stage.groups[1]);
    };
    /** Per-pair stages: the detection wrote how many workgroups cover the pairs. */
    const runPairs = (stage: Stage) => {
      pass.setPipeline(stage.pipeline);
      pass.setBindGroup(0, stage.bindGroup);
      pass.dispatchWorkgroupsIndirect(this.buffers.cinfo, 0);
    };
    /** Stages that run only when the pairs are to be detected again (see `refreshShader`). */
    const runIf = (stage: Stage, args: number) => {
      pass.setPipeline(stage.pipeline);
      pass.setBindGroup(0, stage.bindGroup);
      pass.dispatchWorkgroupsIndirect(this.buffers.refresh, args);
    };
    const [gridBuild, query, blockSum, blockPrefix, compact] = this.detection;
    /** A new snapshot and its pairs, if the truncation before asked for them. */
    const detect = (iteration: boolean) => {
      section('detect: grids');
      runIf(this.snapshot[iteration ? 1 : 0], REFRESH_ARGS.vertices);
      runIf(this.gridClear, REFRESH_ARGS.clear);
      runIf(gridBuild, REFRESH_ARGS.rows);
      section('detect: query');
      runIf(query, REFRESH_ARGS.rows);
      section('detect: pack');
      runIf(blockSum, REFRESH_ARGS.blocks);
      runIf(blockPrefix, REFRESH_ARGS.once);
      runIf(compact, REFRESH_ARGS.rows);
      if (sticking) runIf(this.carry, REFRESH_ARGS.rows);
    };
    if (frame && params.contactStiffness !== 0) run(this.bodyQuery);
    run(this.begin);
    run(this.prepare);
    const planes = contact && params.selfContactTruncation;
    if (contact) {
      // Toward where the iterations start, detecting again whenever a vertex reaches its budget.
      for (let round = 0; round < START_ROUNDS; round++) {
        if (round > 0) run(this.refresh);
        detect(false);
        section('start: planes');
        run(this.refreshPairs);
        if (planes) runIf(this.planeIteration, REFRESH_ARGS.pairs);
        section('start: truncate');
        runIf(this.truncatePrepare, REFRESH_ARGS.vertices);
      }
    } else {
      run(this.truncatePrepare);
    }
    for (let iteration = 0; iteration < params.iterations; iteration++) {
      section('physics');
      this.physics.forEach(run);
      if (contact && params.selfContactStiffness !== 0) {
        section('pair forces');
        runPairs(this.pairForce);
        run(this.contactGather);
      }
      section('network');
      this.network.forEach(run);
      if (planes) {
        section('planes');
        runPairs(this.planeIteration);
      }
      section('truncate');
      run(this.truncateIteration);
      // The pairs the next iteration works with; the last iteration's are the ones settled below.
      if (planes && iteration + 1 < params.iterations) {
        run(this.refresh);
        detect(true);
      }
    }
    section('finish');
    if (sticking) runPairs(this.pairSettle);
    run(this.finish);
    run(this.smooth);
    pass.end();
    let times: GPUBuffer | undefined;
    if (timing && timed.length) {
      times = timing.free.pop();
      if (!times) {
        times = this.device.createBuffer({ size: 16 * TIMED_PASSES, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        timing.made.push(times);
      }
      encoder.resolveQuerySet(timing.set, 0, 2 * timed.length, timing.resolved, 0);
      encoder.copyBufferToBuffer(timing.resolved, 0, times, 0, 16 * timed.length);
    }
    this.device.queue.submit([encoder.finish()]);
    if (timing && times) {
      const buffer = times;
      void buffer.mapAsync(GPUMapMode.READ).then(() => {
        const stamps = new BigInt64Array(buffer.getMappedRange(0, 16 * timed.length));
        timed.forEach((name, k) => {
          const ms = Number(stamps[2 * k + 1] - stamps[2 * k]) / 1e6;
          if (ms >= 0 && ms < 1000) this.profile[name] = (this.profile[name] ?? 0) + ms; // a counter that wrapped or was reset is left out
        });
        this.profile.substeps++;
        buffer.unmap();
        timing.free.push(buffer);
      }, () => {});
    }
    this.latest = null;
  }

  private timer() {
    if (this.timing || !this.device.features.has('timestamp-query')) return this.timing;
    const set = this.device.createQuerySet({ type: 'timestamp', count: 2 * TIMED_PASSES });
    const resolved = this.device.createBuffer({ size: 16 * TIMED_PASSES, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    return (this.timing = { set, resolved, free: [], made: [] });
  }

  /**
   * The positions as of the last submitted substep. The copy is queued right away, so substeps
   * submitted after this call do not show in the result, and need not wait for it: a caller may
   * step on while the result is on its way. Results arrive in the order they were asked for.
   */
  readPositions(): Promise<Float32Array> {
    if (this.latest) return this.latest;
    const { pos, cinfo } = this.buffers;
    const bytes = this.vertexCount * 16;
    let staging = this.staging.pop();
    if (!staging) {
      // Positions, then `cinfo`.
      staging = this.device.createBuffer({ size: bytes + 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      this.stagingMade.push(staging);
    }
    const buffer = staging;
    const encoder = this.device.createCommandEncoder();
    encoder.copyBufferToBuffer(pos, 0, buffer, 0, bytes);
    encoder.copyBufferToBuffer(cinfo, 0, buffer, bytes, 32);
    this.device.queue.submit([encoder.finish()]);
    const epoch = this.epoch;
    const mapped = buffer.mapAsync(GPUMapMode.READ);
    const read = this.readChain.then(async () => {
      await mapped;
      const range = buffer.getMappedRange();
      const data = new Float32Array(range, 0, this.vertexCount * 4);
      const info = new Uint32Array(range, bytes, 8);
      const wanted = info[3], longestRow = info[4], detections = info[5], reached = info[6];
      const out = new Float32Array(this.vertexCount * 3);
      for (let v = 0; v < this.vertexCount; v++) {
        out[3 * v] = data[4 * v];
        out[3 * v + 1] = data[4 * v + 1];
        out[3 * v + 2] = data[4 * v + 2];
      }
      buffer.unmap();
      this.staging.push(buffer);
      if (epoch !== this.epoch) return out;
      this.wanted = wanted;
      this.longestRow = longestRow;
      this.detections = detections;
      this.reached = reached;
      const { edges } = this.model;
      let longest = 0;
      for (let e = 0; e < edges.length; e += 2) {
        const a = 3 * edges[e], b = 3 * edges[e + 1];
        longest = Math.max(longest, (out[a] - out[b]) ** 2 + (out[a + 1] - out[b + 1]) ** 2 + (out[a + 2] - out[b + 2]) ** 2);
      }
      this.longestSeen = Math.sqrt(longest);
      return out;
    });
    this.readChain = read.catch(() => undefined);
    return (this.latest = read);
  }

  setPinTargets(targets: Float32Array) {
    for (let v = 0; v < this.vertexCount; v++) this.vstatic.set(targets.subarray(3 * v, 3 * v + 3), 8 * v);
    this.device.queue.writeBuffer(this.buffers.vstatic, 0, this.vstatic as GPUAllowSharedBufferSource);
  }

  reset(positions: Float32Array, velocities?: Float32Array) {
    const { queue } = this.device;
    const zeros = new Float32Array(this.vertexCount * 4);
    queue.writeBuffer(this.buffers.pos, 0, toVec4(positions) as GPUAllowSharedBufferSource);
    // w: the velocity before, along gravity. Given velocities count as steady (gravity taken to point down).
    const given = velocities ? toVec4(velocities) : null;
    if (given) for (let i = 0; i < given.length; i += 4) given[i + 3] = -given[i + 1];
    queue.writeBuffer(this.buffers.vel, 0, (given ?? zeros) as GPUAllowSharedBufferSource);
    for (const name of ['lastGradient', 'lastUpdate']) queue.writeBuffer(this.buffers[name], 0, zeros);
    queue.writeBuffer(this.buffers.bodyContact, 0, new Float32Array((this.vertexCount + this.model.faceCount) * 16)); // the contacts remembered and the slides carried on

    this.setPinTargets(positions);
    this.writeLogScale();
    this.slidesKept = false;
    this.wanted = this.longestRow = 0;
    this.longestSeen = 0;
    this.latest = null;
    this.epoch++;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const buffer of [...Object.values(this.buffers), ...this.stagingMade]) buffer.destroy();
    if (this.timing) {
      this.timing.set.destroy();
      for (const buffer of [this.timing.resolved, ...this.timing.made]) buffer.destroy();
    }
  }
}

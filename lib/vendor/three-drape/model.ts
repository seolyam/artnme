/**
 * Static cloth model: rest geometry and the topology tables both solvers consume.
 * Mirrors nedo/model.py (ModelBuilder) and nedo/collision/topology.py (mesh_topology).
 */
export interface ClothModel {
  vertexCount: number;
  faceCount: number;
  hingeCount: number;
  rest: Float32Array;
  /** 3 vertex ids per face. */
  faces: Uint32Array;
  /** Unique edges, 2 vertex ids each, sorted. */
  edges: Uint32Array;
  /** 4 ids per hinge: the two opposite vertices, then the shared edge. */
  hinges: Uint32Array;
  /** Rest length of each hinge's shared edge. */
  hingeLength: Float32Array;
  /** Inverse rest shape matrix per face: [00, 01, 10, 11]. */
  dmInverse: Float32Array;
  faceArea: Float32Array;
  /** Rest area lumped to each vertex (a third of each incident face). */
  vertexArea: Float32Array;
  pinned: Uint8Array;
  freeCount: number;
  /** CSR of graph neighbours, self-loop included (the network's message-passing graph). */
  neighborOffsets: Uint32Array;
  neighbors: Uint32Array;
  /** CSR of incident faces; each entry is face * 4 + corner. */
  vertexFaceOffsets: Uint32Array;
  vertexFaces: Uint32Array;
  /** CSR of incident hinges; each entry is hinge * 4 + corner. */
  vertexHingeOffsets: Uint32Array;
  vertexHinges: Uint32Array;
}

function buildCsr(count: number, owners: ArrayLike<number>, values: ArrayLike<number>) {
  const offsets = new Uint32Array(count + 1);
  for (let i = 0; i < owners.length; i++) offsets[owners[i] + 1]++;
  for (let i = 0; i < count; i++) offsets[i + 1] += offsets[i];
  const cursor = offsets.slice(0, count);
  const list = new Uint32Array(owners.length);
  for (let i = 0; i < owners.length; i++) list[cursor[owners[i]]++] = values[i];
  return { offsets, list };
}

export function buildModel(
  rest: Float32Array,
  faces: Uint32Array,
  pinned?: Uint8Array,
): ClothModel {
  const vertexCount = rest.length / 3;
  const faceCount = faces.length / 3;
  if (!Number.isInteger(vertexCount) || !Number.isInteger(faceCount)) {
    throw new Error('three-drape: positions must be xyz triples and faces index triples');
  }

  const dmInverse = new Float32Array(faceCount * 4);
  const faceArea = new Float32Array(faceCount);
  const vertexArea = new Float32Array(vertexCount);
  for (let f = 0; f < faceCount; f++) {
    const i = faces[3 * f] * 3, j = faces[3 * f + 1] * 3, k = faces[3 * f + 2] * 3;
    const ax = rest[j] - rest[i], ay = rest[j + 1] - rest[i + 1], az = rest[j + 2] - rest[i + 2];
    const bx = rest[k] - rest[i], by = rest[k + 1] - rest[i + 1], bz = rest[k + 2] - rest[i + 2];
    const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
    const crossLength = Math.hypot(cx, cy, cz);
    const area = 0.5 * crossLength;
    if (!(area > 1e-12)) throw new Error(`three-drape: face ${f} has zero rest area`);
    const aLength = Math.hypot(ax, ay, az);
    const e0x = ax / aLength, e0y = ay / aLength, e0z = az / aLength;
    const nx = cx / crossLength, ny = cy / crossLength, nz = cz / crossLength;
    let e1x = ny * e0z - nz * e0y, e1y = nz * e0x - nx * e0z, e1z = nx * e0y - ny * e0x;
    const e1Length = Math.hypot(e1x, e1y, e1z);
    e1x /= e1Length; e1y /= e1Length; e1z /= e1Length;
    // dm = [basis0; basis1] @ [first second]
    const m00 = e0x * ax + e0y * ay + e0z * az, m01 = e0x * bx + e0y * by + e0z * bz;
    const m10 = e1x * ax + e1y * ay + e1z * az, m11 = e1x * bx + e1y * by + e1z * bz;
    const det = m00 * m11 - m01 * m10;
    dmInverse[4 * f] = m11 / det;
    dmInverse[4 * f + 1] = -m01 / det;
    dmInverse[4 * f + 2] = -m10 / det;
    dmInverse[4 * f + 3] = m00 / det;
    faceArea[f] = area;
    for (let c = 0; c < 3; c++) vertexArea[faces[3 * f + c]] += area / 3;
  }

  // Edges and hinges.
  const edgeFaces = new Map<number, number[]>();
  for (let f = 0; f < faceCount; f++) {
    for (let c = 0; c < 3; c++) {
      const a = faces[3 * f + c], b = faces[3 * f + ((c + 1) % 3)];
      const key = Math.min(a, b) * vertexCount + Math.max(a, b);
      const list = edgeFaces.get(key);
      if (list) list.push(f); else edgeFaces.set(key, [f]);
    }
  }
  const keys = [...edgeFaces.keys()].sort((x, y) => x - y);
  const edges = new Uint32Array(keys.length * 2);
  const hingeIds: number[] = [];
  const hingeLengths: number[] = [];
  keys.forEach((key, e) => {
    const lo = Math.floor(key / vertexCount), hi = key % vertexCount;
    edges[2 * e] = lo;
    edges[2 * e + 1] = hi;
    const pair = edgeFaces.get(key)!;
    if (pair.length > 2) throw new Error('three-drape: cloth edges must belong to at most two triangles');
    if (pair.length === 2) {
      const opposite = pair.map((f) => {
        for (let c = 0; c < 3; c++) {
          const v = faces[3 * f + c];
          if (v !== lo && v !== hi) return v;
        }
        throw new Error('three-drape: degenerate face');
      });
      hingeIds.push(opposite[0], opposite[1], lo, hi);
      hingeLengths.push(Math.hypot(
        rest[3 * hi] - rest[3 * lo], rest[3 * hi + 1] - rest[3 * lo + 1], rest[3 * hi + 2] - rest[3 * lo + 2]));
    }
  });
  const hinges = Uint32Array.from(hingeIds);
  const hingeCount = hinges.length / 4;

  // Network graph: both edge directions plus self-loops.
  const owners: number[] = [];
  const values: number[] = [];
  for (let e = 0; e < keys.length; e++) {
    owners.push(edges[2 * e + 1], edges[2 * e]);
    values.push(edges[2 * e], edges[2 * e + 1]);
  }
  for (let v = 0; v < vertexCount; v++) {
    owners.push(v);
    values.push(v);
  }
  const graph = buildCsr(vertexCount, owners, values);

  const faceOwners = new Uint32Array(faceCount * 3);
  const faceValues = new Uint32Array(faceCount * 3);
  for (let f = 0; f < faceCount; f++) {
    for (let c = 0; c < 3; c++) {
      faceOwners[3 * f + c] = faces[3 * f + c];
      faceValues[3 * f + c] = f * 4 + c;
    }
  }
  const vertexFaces = buildCsr(vertexCount, faceOwners, faceValues);

  const hingeOwners = new Uint32Array(hingeCount * 4);
  const hingeValues = new Uint32Array(hingeCount * 4);
  for (let h = 0; h < hingeCount; h++) {
    for (let c = 0; c < 4; c++) {
      hingeOwners[4 * h + c] = hinges[4 * h + c];
      hingeValues[4 * h + c] = h * 4 + c;
    }
  }
  const vertexHinges = buildCsr(vertexCount, hingeOwners, hingeValues);

  const pinMask = pinned ? Uint8Array.from(pinned, (p) => (p ? 1 : 0)) : new Uint8Array(vertexCount);
  let freeCount = 0;
  for (let v = 0; v < vertexCount; v++) freeCount += pinMask[v] ? 0 : 1;

  return {
    vertexCount, faceCount, hingeCount,
    rest: Float32Array.from(rest), faces: Uint32Array.from(faces), edges, hinges,
    hingeLength: Float32Array.from(hingeLengths),
    dmInverse, faceArea, vertexArea,
    pinned: pinMask, freeCount,
    neighborOffsets: graph.offsets, neighbors: graph.list,
    vertexFaceOffsets: vertexFaces.offsets, vertexFaces: vertexFaces.list,
    vertexHingeOffsets: vertexHinges.offsets, vertexHinges: vertexHinges.list,
  };
}

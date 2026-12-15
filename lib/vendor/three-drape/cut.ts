/**
 * Cut a triangle mesh open along a path of its edges. The vertices along the path are doubled:
 * the triangles on the left of the path (seen from the side the triangles face, walking the path)
 * get the copies, those on the right keep the originals. Where the path ends inside the mesh its
 * last vertex is not doubled (the tip of the cut); where it ends on the border, or passes a
 * border, the mesh comes apart there.
 *
 * `path` lists vertices, each joined to the next by an edge of the mesh. Returns the triangles of
 * the cut mesh and, for each of its vertices, the vertex of the given mesh it is or copies (the
 * given vertices come first, unchanged). Nothing is said about positions: a copy starts where its
 * original is, and a solver that welds vertices at the same place needs it moved a little.
 */
export function cutAlong(vertexCount: number, faces: ArrayLike<number>, path: ArrayLike<number>): { faces: Uint32Array; source: Uint32Array } {
  const key = (a: number, b: number) => (a < b ? a * vertexCount + b : b * vertexCount + a);
  const facesOf: number[][] = Array.from({ length: vertexCount }, () => []);
  const facesOn = new Map<number, number[]>();
  const faceCount = Math.floor(faces.length / 3);
  for (let f = 0; f < faceCount; f++) {
    for (let k = 0; k < 3; k++) {
      const a = faces[3 * f + k], b = faces[3 * f + ((k + 1) % 3)];
      facesOf[a].push(f);
      const on = facesOn.get(key(a, b));
      if (on) on.push(f); else facesOn.set(key(a, b), [f]);
    }
  }
  /** Does triangle f run from a to b along one of its sides (and not from b to a)? */
  const runs = (f: number, a: number, b: number) => {
    for (let k = 0; k < 3; k++) if (faces[3 * f + k] === a && faces[3 * f + ((k + 1) % 3)] === b) return true;
    return false;
  };
  const cut = new Set<number>();
  for (let i = 0; i + 1 < path.length; i++) if (facesOn.has(key(path[i], path[i + 1]))) cut.add(key(path[i], path[i + 1]));
  const onBorder = (v: number) => facesOf[v].some((f) => {
    for (let k = 0; k < 3; k++) {
      const a = faces[3 * f + k], b = faces[3 * f + ((k + 1) % 3)];
      if ((a === v || b === v) && facesOn.get(key(a, b))!.length < 2) return true;
    }
    return false;
  });
  const out = Uint32Array.from(faces as ArrayLike<number>);
  const source: number[] = Array.from({ length: vertexCount }, (_, v) => v);
  const done = new Set<number>();
  for (let i = 0; i < path.length; i++) {
    const v = path[i];
    if (done.has(v)) continue;
    done.add(v);
    const end = i === 0 || i === path.length - 1;
    if (end && !onBorder(v)) continue;
    // The triangles at v on the left of the path, and everything reached from them around v
    // without crossing the path.
    const left = new Set<number>();
    const queue: number[] = [];
    const seed = (a: number, b: number) => {
      for (const f of facesOn.get(key(a, b)) ?? []) {
        if (runs(f, a, b) && !left.has(f)) { left.add(f); queue.push(f); }
      }
    };
    if (i > 0 && cut.has(key(path[i - 1], v))) seed(path[i - 1], v);
    if (i + 1 < path.length && cut.has(key(v, path[i + 1]))) seed(v, path[i + 1]);
    while (queue.length) {
      const f = queue.pop()!;
      for (let k = 0; k < 3; k++) {
        const w = faces[3 * f + k];
        if (w === v || cut.has(key(v, w))) continue;
        for (const other of facesOn.get(key(v, w))!) {
          if (!left.has(other)) { left.add(other); queue.push(other); }
        }
      }
    }
    if (!left.size || left.size === new Set(facesOf[v]).size) continue; // nothing on one of the sides
    const copy = source.length;
    source.push(v);
    for (const f of left) for (let k = 0; k < 3; k++) if (faces[3 * f + k] === v) out[3 * f + k] = copy;
  }
  return { faces: out, source: Uint32Array.from(source) };
}

/**
 * Put a new vertex on edges of a triangle mesh, so that a cut can pass between the vertices there
 * are (see `cutAlong`, which follows edges). `edges` lists pairs of vertices, each pair an edge of
 * the mesh and listed once. The vertex on pair `i` gets the number `vertexCount + i`, and each
 * triangle on that edge becomes two. Returns the triangles; where a new vertex lies on its edge,
 * and so its position, is the caller's to decide.
 *
 * Two new vertices on two sides of one triangle are joined by an edge afterwards, and so are a
 * new vertex and the corner across from it: a line through a triangle can be followed along edges
 * once the sides it crosses are split.
 */
export function splitEdges(vertexCount: number, faces: ArrayLike<number>, edges: ArrayLike<number>): Uint32Array {
  const out: number[] = Array.from(faces);
  for (let i = 0; 2 * i + 1 < edges.length; i++) {
    const a = edges[2 * i], b = edges[2 * i + 1], added = vertexCount + i;
    const count = out.length;
    for (let f = 0; f < count; f += 3) {
      for (let k = 0; k < 3; k++) {
        const x = out[f + k], y = out[f + ((k + 1) % 3)], z = out[f + ((k + 2) % 3)];
        if (!((x === a && y === b) || (x === b && y === a))) continue;
        // (x, y, z) becomes (x, added, z) and (added, y, z): the same way round.
        out[f] = x; out[f + 1] = added; out[f + 2] = z;
        out.push(added, y, z);
        break;
      }
    }
  }
  return Uint32Array.from(out);
}

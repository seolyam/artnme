import { BufferAttribute, BufferGeometry, Mesh } from 'three';

/**
 * A finer mesh to draw in place of a simulated one. The solver's cost grows with the number of
 * cloth vertices, so a cloth can be simulated coarse and drawn smooth: every vertex of the fine
 * mesh is a fixed weighted mean of a few vertices of the coarse one (Loop subdivision), worked out
 * once. Folds smaller than a coarse triangle are not invented; the coarse folds are rounded off.
 *
 *   const surface = new SmoothSurface(cloth.mesh, 1);
 *   cloth.mesh.visible = false;
 *   scene.add(surface.mesh);
 *   await drape.step(1 / 60);
 *   surface.update();
 *
 * Each level makes four triangles out of one (0 levels: the same mesh, welded). The fine mesh has positions and normals only (no
 * UVs), shares the source's material and is kept at the source's place in the scene. Where the
 * coarse mesh is curved the surface lies slightly inside it.
 */
export class SmoothSurface {
  readonly mesh: Mesh;
  /** Welded source vertex for each row entry, and its weight; rows[v] .. rows[v + 1] belong to fine vertex v. */
  private rows: Uint32Array;
  private sources: Uint32Array;
  private weights: Float32Array;
  /** One source vertex for each welded vertex. */
  private representative: Uint32Array;
  private coarse: Float32Array;

  constructor(readonly source: Mesh, levels = 1) {
    const geometry = source.geometry;
    const position = geometry.getAttribute('position');
    // Weld vertices at the same place (UV seams, non-indexed geometry), as the solver does.
    const welded = new Map<string, number>();
    const map = new Uint32Array(position.count);
    const representative: number[] = [];
    for (let i = 0; i < position.count; i++) {
      const key = `${position.getX(i)},${position.getY(i)},${position.getZ(i)}`;
      let id = welded.get(key);
      if (id === undefined) {
        id = representative.length;
        welded.set(key, id);
        representative.push(i);
      }
      map[i] = id;
    }
    this.representative = Uint32Array.from(representative);
    this.coarse = new Float32Array(3 * representative.length);
    const index = geometry.getIndex();
    const corners = index ? index.count : position.count;
    let faces: number[] = [];
    for (let c = 0; c + 2 < corners; c += 3) {
      const a = map[index ? index.getX(c) : c], b = map[index ? index.getX(c + 1) : c + 1], d = map[index ? index.getX(c + 2) : c + 2];
      if (a !== b && b !== d && d !== a) faces.push(a, b, d);
    }
    // Each fine vertex as weights over the welded source vertices.
    let vertices: Map<number, number>[] = representative.map((_, v) => new Map([[v, 1]]));
    for (let level = 0; level < Math.max(0, Math.round(levels)); level++) {
      const next = subdivide(vertices.length, faces);
      vertices = next.rows.map((row) => {
        const combined = new Map<number, number>();
        for (const [vertex, weight] of row) {
          for (const [from, share] of vertices[vertex]) combined.set(from, (combined.get(from) ?? 0) + weight * share);
        }
        return combined;
      });
      faces = next.faces;
    }
    this.rows = new Uint32Array(vertices.length + 1);
    vertices.forEach((row, v) => (this.rows[v + 1] = this.rows[v] + row.size));
    this.sources = new Uint32Array(this.rows[vertices.length]);
    this.weights = new Float32Array(this.rows[vertices.length]);
    vertices.forEach((row, v) => {
      let at = this.rows[v];
      for (const [from, weight] of row) {
        this.sources[at] = from;
        this.weights[at++] = weight;
      }
    });
    const fine = new BufferGeometry();
    fine.setAttribute('position', new BufferAttribute(new Float32Array(3 * vertices.length), 3));
    fine.setIndex(new BufferAttribute(Uint32Array.from(faces), 1));
    this.mesh = new Mesh(fine, source.material);
    this.mesh.castShadow = source.castShadow;
    this.mesh.receiveShadow = source.receiveShadow;
    this.mesh.frustumCulled = source.frustumCulled;
    this.mesh.matrixAutoUpdate = false;
    this.update();
  }

  /**
   * Bring the fine mesh up to date with the source mesh. Call after every step. `positions` stands
   * in for the source's position attribute (same layout), to draw something else than its present
   * state: a blend of its last two states, say.
   */
  update(positions?: ArrayLike<number>) {
    const from = positions ?? (this.source.geometry.getAttribute('position').array as ArrayLike<number>);
    const { coarse, representative, rows, sources, weights } = this;
    for (let w = 0; w < representative.length; w++) {
      const i = 3 * representative[w];
      coarse[3 * w] = from[i];
      coarse[3 * w + 1] = from[i + 1];
      coarse[3 * w + 2] = from[i + 2];
    }
    const attribute = this.mesh.geometry.getAttribute('position') as BufferAttribute;
    const out = attribute.array as Float32Array;
    for (let v = 0; v + 1 < rows.length; v++) {
      let x = 0, y = 0, z = 0;
      for (let k = rows[v]; k < rows[v + 1]; k++) {
        const from = 3 * sources[k], weight = weights[k];
        x += weight * coarse[from];
        y += weight * coarse[from + 1];
        z += weight * coarse[from + 2];
      }
      out[3 * v] = x;
      out[3 * v + 1] = y;
      out[3 * v + 2] = z;
    }
    attribute.needsUpdate = true;
    this.mesh.geometry.computeVertexNormals();
    this.mesh.geometry.computeBoundingSphere();
    this.source.updateWorldMatrix(true, false);
    this.mesh.matrix.copy(this.source.matrixWorld);
    if (this.mesh.parent) {
      this.mesh.parent.updateWorldMatrix(true, false);
      this.mesh.matrix.premultiply(this.mesh.parent.matrixWorld.clone().invert());
    }
    this.mesh.matrixWorldNeedsUpdate = true;
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
  }
}

/**
 * One level of Loop subdivision: the vertices of the finer mesh as weights over the given ones
 * (the old vertices first, then one per edge), and its triangles.
 */
export function subdivide(vertexCount: number, faces: ArrayLike<number>): { rows: Map<number, number>[]; faces: number[] } {
  // Per edge: its new vertex, and the corners opposite to it (one per triangle on the edge).
  const edges = new Map<number, { id: number; a: number; b: number; opposite: number[] }>();
  const edge = (a: number, b: number, opposite: number) => {
    const key = Math.min(a, b) * vertexCount + Math.max(a, b);
    let found = edges.get(key);
    if (!found) edges.set(key, found = { id: vertexCount + edges.size, a, b, opposite: [] });
    found.opposite.push(opposite);
    return found.id;
  };
  const fine: number[] = [];
  for (let f = 0; f + 2 < faces.length; f += 3) {
    const a = faces[f], b = faces[f + 1], c = faces[f + 2];
    const ab = edge(a, b, c), bc = edge(b, c, a), ca = edge(c, a, b);
    fine.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
  }
  const neighbours: number[][] = Array.from({ length: vertexCount }, () => []);
  const border: number[][] = Array.from({ length: vertexCount }, () => []);
  const rows: Map<number, number>[] = new Array(vertexCount + edges.size);
  for (const { id, a, b, opposite } of edges.values()) {
    neighbours[a].push(b);
    neighbours[b].push(a);
    // An edge with one triangle is on the border; one with more than two is treated the same way.
    if (opposite.length === 2) {
      rows[id] = new Map([[a, 3 / 8], [b, 3 / 8]]);
      for (const corner of opposite) rows[id].set(corner, (rows[id].get(corner) ?? 0) + 1 / 8);
    } else {
      border[a].push(b);
      border[b].push(a);
      rows[id] = new Map([[a, 1 / 2], [b, 1 / 2]]);
    }
  }
  for (let v = 0; v < vertexCount; v++) {
    const around = neighbours[v];
    if (border[v].length === 2) {
      // On the border only the border counts, so that two cloths cut along the same line still meet.
      rows[v] = new Map([[v, 3 / 4]]);
      for (const other of border[v]) rows[v].set(other, (rows[v].get(other) ?? 0) + 1 / 8);
    } else if (border[v].length || around.length < 3) {
      rows[v] = new Map([[v, 1]]); // a corner where borders meet, or a loose vertex: stays put
    } else {
      const share = around.length === 3 ? 3 / 16 : 3 / (8 * around.length);
      rows[v] = new Map([[v, 1 - around.length * share]]);
      for (const other of around) rows[v].set(other, share);
    }
  }
  return { rows, faces: fine };
}

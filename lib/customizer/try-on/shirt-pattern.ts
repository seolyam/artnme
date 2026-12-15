import type { ShirtCut } from "./sizes";

// A short-sleeved shirt sewn the way a real one is, for the cloth solver.
// Adapted from buildShirt in three-drape's demo (Apache-2.0, see
// lib/vendor/three-drape): a front and a back panel are cut flat from the same
// T-shaped pattern (body and both sleeves in one piece, for a figure with its
// arms out) and sewn along the sides, under and over the sleeves, and over the
// shoulders. Neck, sleeve ends and hem stay open.
//
// Changed here: the pattern comes from a size (lib/customizer/try-on/sizes),
// the wrap around the body follows the measured chest, every vertex has a UV for
// the print, and the seams are kept as one vertex per panel (same position, so
// the solver welds them) so each panel keeps its own UVs.

export interface ShirtPattern {
  /** Rest shape: the two panels lying flat on each other, 3 numbers a vertex. */
  rest: Float32Array;
  /** Start shape, wrapped around the body. */
  worn: Float32Array;
  uv: Float32Array;
  index: Uint32Array;
  /** 0 front, 1 back, per vertex. */
  panel: Uint8Array;
  /** Shoulder-seam vertices next to the neck, to pin on the shoulders. */
  hung: number[];
  /** Pattern extents, metres: the shoulder line, the hem, half the width across the sleeves. */
  top: number;
  hem: number;
  sleeve: number;
  /** The neckline, metres: half its width and its depth on each panel. */
  neck: { half: number; front: number; back: number };
}

/** How far outside the chest the shirt starts when the shirt is no bigger than the body. */
const CLEAR = 1.06;

function ellipsePerimeter(a: number, b: number) {
  // Ramanujan's approximation.
  return Math.PI * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b)));
}

export function buildShirtPattern({
  cut,
  spacing,
  arm,
  chest,
}: {
  cut: ShirtCut;
  /** Grid spacing in metres. The demo found 3 cm and up lets a shoulder slip out through the neck. */
  spacing: number;
  /** Where the left upper arm joint is, world space. */
  arm: { y: number; z: number };
  /** Half the body's width and depth at the chest, metres, centred on x = z = 0. */
  chest: { x: number; z: number };
}): ShirtPattern {
  const { half: HALF, sleeve: SLEEVE, rise: RISE, neck: NECK } = cut;
  const top = arm.y + RISE;
  const hem = top - cut.length;
  const armpit = arm.y - RISE;
  const nx = 2 * Math.round(SLEEVE / spacing);
  const ny = Math.round((top - hem) / spacing);
  const dx = (2 * SLEEVE) / nx;
  const dy = (top - hem) / ny;

  // Wrap the body panel around an ellipse just outside the chest, or as big as
  // the shirt when the shirt is the larger: it starts loose and the solver lets
  // it fall onto the body, or starts stretched and pulls in tight.
  const fit = Math.max(CLEAR, (4 * HALF) / ellipsePerimeter(chest.x, chest.z));
  const chestX = chest.x * fit;
  const chestZ = chest.z * fit;
  // Where the sleeve starts to leave the body, scaled from the demo's 0.15 / 0.23 for a 0.22 half width.
  const sleeveFrom = 0.68 * HALF;
  const sleeveTo = 1.05 * HALF;

  const inside = (i: number, j: number, neckDepth: number) => {
    if (i < 0 || j < 0 || i >= nx || j >= ny) return false;
    const x = -SLEEVE + (i + 0.5) * dx;
    const y = hem + (j + 0.5) * dy;
    if (Math.abs(x) > HALF && y < armpit) return false;
    if (neckDepth === 0) return true;
    // Only cells wholly inside the neckline are cut away, so a coarse grid makes the
    // opening smaller, not larger.
    for (const cx of [x - dx / 2, x + dx / 2]) {
      for (const cy of [y - dy / 2, y + dy / 2]) if ((cx / NECK) ** 2 + ((top - cy) / neckDepth) ** 2 > 1) return true;
    }
    return false;
  };
  // A seam vertex lies on the outline of the T, but not on the hem or a sleeve end.
  const seam = (i: number, j: number) => {
    if (j === 0 || i === 0 || i === nx) return false;
    const around = [inside(i - 1, j - 1, 0), inside(i, j - 1, 0), inside(i - 1, j, 0), inside(i, j, 0)];
    return around.some(Boolean) && !around.every(Boolean);
  };
  const smooth = (from: number, to: number, value: number) => {
    const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
    return t * t * (3 - 2 * t);
  };
  const radius = (2 * RISE) / Math.PI; // of the sleeve tube: half its circumference is the sleeve's height
  const wear = (x: number, y: number, side: number) => {
    const sleeve = smooth(sleeveFrom, sleeveTo, Math.abs(x)) * smooth(armpit - 0.06, armpit, y);
    const around = (Math.min(1, Math.max(-1, x / HALF)) * Math.PI) / 2;
    const over = y > arm.y ? (Math.min(1, (y - arm.y) / RISE) * Math.PI) / 2 : 0;
    const body = [
      chestX * Math.sin(around),
      y > arm.y ? arm.y + 0.055 * Math.sin(over) : y,
      side * chestZ * Math.cos(around) * Math.cos(over),
    ];
    const turn = (Math.min(1, Math.max(-1, (y - arm.y) / RISE)) * Math.PI) / 2;
    const tube = [x, arm.y + radius * Math.sin(turn), arm.z + side * radius * Math.cos(turn)];
    return body.map((value, c) => value + sleeve * (tube[c] - value));
  };

  const rest: number[] = [];
  const worn: number[] = [];
  const uv: number[] = [];
  const panelOf: number[] = [];
  const index: number[] = [];
  const hung: number[] = [];
  const ids = [new Map<number, number>(), new Map<number, number>()];
  const vertex = (panel: number, i: number, j: number) => {
    const key = j * (nx + 1) + i;
    let id = ids[panel].get(key);
    if (id !== undefined) return id;
    id = rest.length / 3;
    ids[panel].set(key, id);
    const sewn = seam(i, j);
    const x = -SLEEVE + i * dx;
    const y = hem + j * dy;
    const side = panel ? -1 : 1;
    // Sewn vertices sit on each other (z = 0) and are welded by the solver; the rest
    // lie 1 mm apart so the panels stay two layers.
    rest.push(x, y, sewn ? 0 : side * 0.001);
    worn.push(...wear(x, y, side));
    // Front panel on the left half of the print texture, back panel on the right half
    // as seen from behind (world +x is on the viewer's left there).
    const u = (panel ? -x + SLEEVE : x + SLEEVE) / (2 * SLEEVE);
    uv.push(0.5 * panel + 0.5 * u, (y - hem) / (top - hem));
    panelOf.push(panel);
    if (sewn && j === ny && Math.abs(x) < 0.12) hung.push(id);
    return id;
  };
  for (let panel = 0; panel < 2; panel++) {
    const neckDepth = panel ? cut.backNeck : cut.frontNeck;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        if (!inside(i, j, neckDepth)) continue;
        const a = vertex(panel, i, j);
        const b = vertex(panel, i + 1, j);
        const c = vertex(panel, i, j + 1);
        const d = vertex(panel, i + 1, j + 1);
        const quad = (i + j) % 2 ? [a, b, c, b, d, c] : [a, b, d, a, d, c];
        // The back panel is seen from behind.
        for (let k = 0; k < 6; k += 3) index.push(quad[k], quad[k + (panel ? 2 : 1)], quad[k + (panel ? 1 : 2)]);
      }
    }
  }
  return {
    rest: Float32Array.from(rest),
    worn: Float32Array.from(worn),
    uv: Float32Array.from(uv),
    index: Uint32Array.from(index),
    panel: Uint8Array.from(panelOf),
    hung,
    top,
    hem,
    sleeve: SLEEVE,
    neck: { half: NECK, front: cut.frontNeck, back: cut.backNeck },
  };
}

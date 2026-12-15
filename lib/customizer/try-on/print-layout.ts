import type { DesignAsset } from "@/components/customizer/CustomizerProvider";
import type { ShirtPattern } from "./shirt-pattern";

// Where each studio print goes on the fitting room shirt's texture. The studio
// places prints in /images/shirt.glb's space, which is in metres; the fitting
// room keeps their real size and their distance below the shoulder line, so a
// 28 cm print stays 28 cm on every size, as it would on the press.

/** Shoulder line (highest point) of /images/shirt.glb in the studio's space. */
export const STUDIO_SHOULDER_Y = 1.63;

export type PrintAsset = Pick<DesignAsset, "placement" | "position" | "rotation" | "scale" | "flipped">;

/** The print texture: front panel on the left half, back on the right, square pixels. */
export function textureSize(pattern: Pick<ShirtPattern, "top" | "hem" | "sleeve">, width = 2048) {
  const half = width / 2;
  return { width, height: Math.round((half * (pattern.top - pattern.hem)) / (2 * pattern.sleeve)) };
}

/**
 * The necklines as ellipses on the texture (px, canvas y down), front then back.
 * The cloth is cut on a grid, which leaves a stepped neckline: the texture cuts
 * the smooth curve, and the material discards what lies outside it.
 */
export function neckCutouts(
  pattern: Pick<ShirtPattern, "sleeve" | "neck">,
  size: { width: number; height: number },
) {
  const pxPerM = size.width / 2 / (2 * pattern.sleeve);
  const rx = pattern.neck.half * pxPerM;
  return [
    { cx: size.width / 4, cy: 0, rx, ry: pattern.neck.front * pxPerM },
    { cx: (3 * size.width) / 4, cy: 0, rx, ry: pattern.neck.back * pxPerM },
  ];
}

/** Centre, size (px, canvas y down) and turn (radians, canvas direction) of one print. */
export function printRect(
  asset: PrintAsset,
  pattern: Pick<ShirtPattern, "sleeve">,
  size: { width: number; height: number },
) {
  const pxPerM = size.width / 2 / (2 * pattern.sleeve);
  const front = asset.placement === "front";
  // Each half is drawn as its viewer sees it: from behind, world +x is on the left.
  const xView = front ? asset.position[0] : -asset.position[0];
  return {
    cx: (front ? 0 : size.width / 2) + (xView + pattern.sleeve) * pxPerM,
    cy: (STUDIO_SHOULDER_Y - asset.position[1]) * pxPerM,
    w: asset.scale[0] * pxPerM,
    h: asset.scale[1] * pxPerM,
    // The studio turns prints counter-clockwise as their viewer sees them; canvas y points down.
    rotation: -asset.rotation[2],
    mirror: asset.flipped,
  };
}

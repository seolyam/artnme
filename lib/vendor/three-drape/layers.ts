import { GreaterEqualStencilFunc, KeepStencilOp, ReplaceStencilOp, type Material, type Object3D } from 'three';

/**
 * Draws garments worn over one another in their order, whatever the simulation says. Two cloths
 * (two `addCloth` calls) do not collide with each other, so the one worn underneath can come
 * through the one on top. This hides that in the drawing: wherever a garment is seen, the ones
 * worn under it are not drawn over it, however far through they have come.
 *
 *   const renderer = new THREE.WebGLRenderer({ stencil: true });
 *   layerGarments([skirtSurface.mesh, shirtSurface.mesh, jacketSurface.mesh]); // innermost first
 *
 * The outermost garment is drawn first and marks its pixels in the stencil buffer; each one under
 * it is drawn after it and only where no garment above it has been. Everything else in the scene
 * is still sorted by depth, so an arm in front of the shirt covers it as before. It needs a
 * renderer with a stencil buffer, the garments opaque, and one material per garment (the settings
 * are on the material). Call it again when a mesh is replaced (after a cut, a new SmoothSurface).
 *
 * What it gets wrong: an inner garment that is rightly in front of an outer one with nothing
 * between them (a skirt blown up over the shirt) is hidden behind it too.
 */
export function layerGarments(meshes: (Object3D & { material: Material | Material[] })[], renderOrder = 1): void {
  const count = meshes.length;
  meshes.forEach((mesh, index) => {
    const rank = index + 1; // the outermost has the highest
    mesh.renderOrder = renderOrder + count - rank; // and is drawn first
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      material.stencilWrite = true;
      material.stencilRef = rank;
      material.stencilFunc = GreaterEqualStencilFunc; // drawn where no garment above it has been; over itself, depth decides
      material.stencilFail = KeepStencilOp;
      material.stencilZFail = KeepStencilOp;
      material.stencilZPass = ReplaceStencilOp;
    }
  });
}

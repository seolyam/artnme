import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";

// The 3D Studio's shirt (components/customizer/Shirt.tsx). The model was 37 MB,
// over half of it textures the Studio never drew. It is now stored with only
// what the Studio uses, and these tests hold it to the original surface, so
// prints and saved designs land exactly where they did.

const URL_PATH = "public/images/shirt.glb";

/** Measured from the original model (git 25c6c17, public/images/shirt.glb), in the Studio's space. */
const ORIGINAL = {
  triangles: 426350,
  area: 1.8689585640261497,
  moment: [0.0005136058772906152, 2.396451763465287, -0.042135890070207294],
  min: [-0.31248798966407776, 0.9200469851493835, -0.16307899355888367],
  max: [0.324537992477417, 1.6308540105819702, 0.15813300013542175],
};

async function load() {
  const bytes = readFileSync(URL_PATH);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  await MeshoptDecoder.ready;
  const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(buffer, "");
  return { bytes, gltf };
}

/** Triangle count, total area and its first moment, in world space: as Shirt.tsx sees the model. */
function surface(scene: THREE.Object3D) {
  let triangles = 0;
  let area = 0;
  const moment = [0, 0, 0];
  const box = new THREE.Box3();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  scene.updateMatrixWorld(true);
  scene.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    const geometry = mesh.geometry.clone().applyMatrix4(mesh.matrixWorld);
    geometry.computeBoundingBox();
    box.union(geometry.boundingBox!);
    const position = geometry.getAttribute("position");
    const index = geometry.getIndex()!;
    for (let t = 0; t < index.count; t += 3) {
      a.fromBufferAttribute(position, index.getX(t));
      b.fromBufferAttribute(position, index.getX(t + 1));
      c.fromBufferAttribute(position, index.getX(t + 2));
      const s = new THREE.Triangle(a, b, c).getArea();
      triangles++;
      area += s;
      moment[0] += (s * (a.x + b.x + c.x)) / 3;
      moment[1] += (s * (a.y + b.y + c.y)) / 3;
      moment[2] += (s * (a.z + b.z + c.z)) / 3;
    }
  });
  return { triangles, area, moment, min: box.min.toArray(), max: box.max.toArray() };
}

describe("Studio shirt model", () => {
  it("is small enough for mobile data", async () => {
    const { bytes } = await load();
    expect(bytes.byteLength).toBeLessThan(4 * 1024 * 1024);
  });

  it("carries no textures (the Studio draws its own colour)", async () => {
    const { gltf } = await load();
    const json = gltf.parser.json;
    expect(json.images ?? []).toHaveLength(0);
    expect(json.textures ?? []).toHaveLength(0);
  });

  it("keeps the original surface exactly, so prints land where they did", async () => {
    const { gltf } = await load();
    const now = surface(gltf.scene);
    expect(now.triangles).toBe(ORIGINAL.triangles);
    expect(now.area).toBeCloseTo(ORIGINAL.area, 6);
    for (let i = 0; i < 3; i++) {
      expect(now.moment[i]).toBeCloseTo(ORIGINAL.moment[i], 6);
      expect(now.min[i]).toBeCloseTo(ORIGINAL.min[i], 6);
      expect(now.max[i]).toBeCloseTo(ORIGINAL.max[i], 6);
    }
  });
});

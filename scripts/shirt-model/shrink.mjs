// Shrinks the 3D Studio's shirt model (public/images/shirt.glb) to what the
// Studio uses. Shirt.tsx merges the meshes, paints its own colour and
// recomputes normals, so only positions and triangles are kept. The textures,
// normals, tangents and UVs (about 37 MB of the original) are dropped. The
// result is then meshopt-compressed by gltfpack with quantization off, so
// every vertex keeps its exact position and prints land where they did
// (lib/customizer/shirt-model.test.ts checks this against the original).
//
//   git show 25c6c17:public/images/shirt.glb > original.glb
//   node scripts/shirt-model/shrink.mjs original.glb public/images/shirt.glb
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { execSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("usage: shrink.mjs <in.glb> <out.glb>");

const glb = readFileSync(input);
const jsonLength = glb.readUInt32LE(12);
const gltf = JSON.parse(glb.subarray(20, 20 + jsonLength).toString());
const bin = glb.subarray(20 + jsonLength + 8);

const SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const BYTES = { 5126: 4, 5125: 4, 5123: 2, 5121: 1 };
function read(index) {
  const a = gltf.accessors[index];
  const view = gltf.bufferViews[a.bufferView];
  const n = SIZE[a.type], size = BYTES[a.componentType];
  const stride = view.byteStride ?? n * size;
  const start = (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
  const out = a.componentType === 5126 ? new Float32Array(a.count * n) : new Uint32Array(a.count * n);
  for (let i = 0; i < a.count; i++)
    for (let c = 0; c < n; c++) {
      const p = start + i * stride + c * size;
      out[i * n + c] =
        a.componentType === 5126 ? bin.readFloatLE(p) : a.componentType === 5125 ? bin.readUInt32LE(p)
        : a.componentType === 5123 ? bin.readUInt16LE(p) : bin[p];
    }
  return out;
}

const chunks = [], bufferViews = [], accessors = [];
let offset = 0;
function add(data, target, accessor) {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, target });
  chunks.push(bytes, Buffer.alloc(-bytes.length & 3));
  offset += bytes.length + (-bytes.length & 3);
  accessors.push({ bufferView: bufferViews.length - 1, ...accessor });
  return accessors.length - 1;
}

const meshes = gltf.meshes.map((mesh) => ({
  name: mesh.name,
  primitives: mesh.primitives.map((p) => {
    const position = read(p.attributes.POSITION);
    const index = read(p.indices);
    const count = position.length / 3;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < position.length; i++) {
      min[i % 3] = Math.min(min[i % 3], position[i]);
      max[i % 3] = Math.max(max[i % 3], position[i]);
    }
    const small = count <= 65536;
    return {
      attributes: { POSITION: add(position, 34962, { componentType: 5126, count, type: "VEC3", min, max }) },
      indices: add(small ? Uint16Array.from(index) : index, 34963, {
        componentType: small ? 5123 : 5125, count: index.length, type: "SCALAR",
      }),
      material: 0,
      mode: 4,
    };
  }),
}));

const stripped = {
  asset: { version: "2.0", generator: "artnme shrink.mjs" },
  scene: gltf.scene ?? 0,
  scenes: gltf.scenes,
  nodes: gltf.nodes,
  meshes,
  materials: [{ name: "shirt", doubleSided: true }],
  accessors,
  bufferViews,
  buffers: [{ byteLength: offset }],
};
const text = Buffer.from(JSON.stringify(stripped));
const json = Buffer.concat([text, Buffer.alloc(-text.length & 3, 0x20)]);
const body = Buffer.concat(chunks);
const header = Buffer.alloc(12);
header.write("glTF", 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + json.length + 8 + body.length, 8);
const chunk = (type, data) => {
  const h = Buffer.alloc(8);
  h.writeUInt32LE(data.length, 0);
  h.write(type, 4);
  return [h, data];
};
const tmp = join(mkdtempSync(join(tmpdir(), "shirt-")), "stripped.glb");
writeFileSync(tmp, Buffer.concat([header, ...chunk("JSON", json), ...chunk("BIN\0", body)]));

// -c: meshopt compression (drei's useGLTF decodes it); -noq: no quantization, positions stay exact.
execSync(`npx -y gltfpack@1.3.0 -i "${tmp}" -o "${output}" -c -noq`, { stdio: "inherit" });
console.log(input, glb.length, "bytes ->", output, readFileSync(output).length, "bytes");

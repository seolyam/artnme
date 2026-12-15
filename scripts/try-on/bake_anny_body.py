# Bakes the fitting room's mannequins from Anny (NAVER LABS, Apache-2.0; its
# MakeHuman-derived mesh is CC0 via MPFB2). Not run by the app: run it once and
# commit the output. Writes public/try-on/body-male.bin and body-female.bin.
#
#   uv venv --python 3.12 .venv && uv pip install --python .venv/Scripts/python.exe anny==0.6.2
#   .venv/Scripts/python.exe -I scripts/try-on/bake_anny_body.py <repo>/public/try-on
#
# Each file holds six T-posed shapes of one gender: height parameter 0 and 1 by
# weight parameter -1, 0.5 and 4. Anny's shape is linear in height and piecewise
# linear in weight with one kink at 0.5 (its "average" anchor), so blending these
# six bilinearly matches Anny's own blend; weight is extrapolated past Anny's 0..1
# (as the NeDO fitting-room demo does) so slim and heavy bodies are reachable:
# about 43-103 kg at 163 cm. Tables of real height and mass over the same
# parameters let the page find the blend for a height in cm and a weight in kg.
import json, struct, sys
from pathlib import Path

import numpy as np
import torch
import anny

OUT = Path(sys.argv[1] if len(sys.argv) > 1 else "public/try-on")
HEIGHTS = (0.0, 1.0)
WEIGHTS = (-1.0, 0.5, 4.0)
TABLE_H = np.linspace(0, 1, 9)
TABLE_W = np.linspace(-1, 4, 11)
AGE = 0.75  # Anny's "young" adult anchor
UPPER = {"spine01", "spine02", "clavicle.L", "clavicle.R", "shoulder01.L", "shoulder01.R"}

model = anny.Anny(topology="notoes", extrapolate_phenotypes=True)
labels = model.bone_labels
measure = anny.Anthropometry(model)
faces = model.faces.cpu().numpy().astype(np.uint16)


def rotation_between(a, b):
    a = a / np.linalg.norm(a)
    b = b / np.linalg.norm(b)
    v, c = np.cross(a, b), float(np.dot(a, b))
    s = float(np.linalg.norm(v))
    if s < 1e-9:
        return np.eye(3)
    k = v / s
    K = np.array([[0, -k[2], k[1]], [k[2], 0, -k[0]], [-k[1], k[0], 0]])
    angle = np.arctan2(s, c)
    return np.eye(3) + np.sin(angle) * K + (1 - np.cos(angle)) * K @ K


def t_pose(phenotype):
    """Arms straight out to the sides: the shirt pattern's sleeves are horizontal."""
    heads = model(phenotype_kwargs=phenotype)["bone_poses"][0, :, :3, 3].detach().numpy()
    pose = torch.eye(4).repeat(1, len(labels), 1, 1)
    for side, sx in (("L", 1.0), ("R", -1.0)):
        upper, lower, wrist = (heads[labels.index(f"{b}.{side}")] for b in ("upperarm01", "lowerarm01", "wrist"))
        out = np.array([sx, 0.0, 0.0])
        r_upper = rotation_between(lower - upper, out)
        r_lower = r_upper.T @ rotation_between(wrist - lower, out)
        pose[0, labels.index(f"upperarm01.{side}"), :3, :3] = torch.tensor(r_upper, dtype=torch.float32)
        pose[0, labels.index(f"lowerarm01.{side}"), :3, :3] = torch.tensor(r_lower, dtype=torch.float32)
    return pose


def to_three(p):
    """Anny is Z-up facing -Y; three.js is Y-up facing +Z."""
    return np.stack([p[..., 0], p[..., 2], -p[..., 1]], axis=-1)


def upper_trunk_mask():
    weights = model.vertex_bone_weights.detach().cpu().numpy()
    indices = model.vertex_bone_indices.detach().cpu().numpy()
    dominant = indices[np.arange(len(indices)), weights.argmax(axis=1)]
    return np.array([labels[b] in UPPER for b in dominant], dtype=np.uint8)


def bake(gender, path):
    shapes, arms, necks = [], [], []
    for uh in HEIGHTS:
        for uw in WEIGHTS:
            phenotype = dict(gender=gender, age=AGE, height=uh, weight=uw)
            out = model(pose_parameters=t_pose(phenotype), phenotype_kwargs=phenotype)
            verts = to_three(out["vertices"][0].detach().numpy())
            heads = to_three(out["bone_poses"][0, :, :3, 3].detach().numpy())
            floor = verts[:, 1].min()
            verts[:, 1] -= floor
            heads[:, 1] -= floor
            shapes.append(verts)
            arms.append(heads[labels.index("upperarm01.L")].tolist())
            necks.append(heads[labels.index("neck01")].tolist())
    heights, masses = [], []
    for uh in TABLE_H:
        for uw in TABLE_W:
            rest = model(phenotype_kwargs=dict(gender=gender, age=AGE, height=float(uh), weight=float(uw)))["rest_vertices"]
            r = measure(rest)
            heights.append(round(float(r["height"]), 4))
            masses.append(round(float(r["mass"]), 2))

    stacked = np.stack(shapes)
    lo = stacked.reshape(-1, 3).min(axis=0)
    scale = (stacked.reshape(-1, 3).max(axis=0) - lo) / 65535
    quantized = np.round((stacked - lo) / scale).astype(np.uint16)

    arrays, blobs, offset = {}, [], 0
    for name, data in (("positions", quantized), ("index", faces), ("upper", upper_trunk_mask())):
        raw = np.ascontiguousarray(data).tobytes()
        arrays[name] = {"offset": offset, "length": int(data.size), "type": {np.uint16: "u16", np.uint8: "u8"}[data.dtype.type]}
        raw += b"\0" * (-len(raw) % 4)
        blobs.append(raw)
        offset += len(raw)
    header = {
        "vertexCount": int(stacked.shape[1]),
        "heights": list(HEIGHTS),
        "weights": list(WEIGHTS),
        "quantization": {"min": lo.tolist(), "scale": scale.tolist()},
        "arm": arms,
        "neck": necks,
        "table": {"heights": TABLE_H.tolist(), "weights": TABLE_W.tolist(), "heightM": heights, "massKg": masses},
        "arrays": arrays,
        "source": f"Anny {anny.__version__} (Apache-2.0), topology notoes (CC0, MPFB2)",
    }
    text = json.dumps(header, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    path.write_bytes(b"ABDY" + struct.pack("<II", 1, len(text)) + text + b"".join(blobs))
    print(path, path.stat().st_size, "bytes; height", min(heights), "-", max(heights), "m; mass", min(masses), "-", max(masses), "kg")


OUT.mkdir(parents=True, exist_ok=True)
bake(0.0, OUT / "body-male.bin")
bake(1.0, OUT / "body-female.bin")

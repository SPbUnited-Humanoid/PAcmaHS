"""Rebuild public/sim-3d/k1.glb from the same NUSim archive as the simulator.

Development only (CPython 3.12; meshoptimizer may need a C++ compiler):
    python -m pip install mujoco==3.10.0 meshoptimizer==0.2.30a0 numpy==2.3.5
    python -B sim/k1/tools/export_k1.py
    node --test tests/k1-simulator-3d-assets.test.mjs

No additional runtime dependency, network fetch, or physics engine in the viewer.
"""

from contextlib import chdir
import json
from pathlib import Path
import struct
import sys
import tempfile

import meshoptimizer as meshopt
import mujoco as mj
import numpy as np

K1 = Path(__file__).resolve().parents[1]
OUT = K1.parents[1] / "public/sim-3d/k1.glb"
sys.path.insert(0, str(K1))
import sources  # noqa: E402


def material(model, index):
    name = model.mat(index).name
    rgb = model.mat_rgba[index, :3].astype(float)
    if name == "k1_jersey":
        # NUSim's unpainted jersey is a flat texture; the viewer tints it by team.
        rgb = model.tex_data[:3] / 255.0
    # glTF stores linear factors, not the display colours from the original viewer.
    linear = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    return {
        "name": name,
        "pbrMetallicRoughness": {
            "baseColorFactor": [*linear.tolist(), 1],
            "metallicFactor": 0.0,
            "roughnessFactor": 0.68,
        },
    }


def simplify(model, geom):
    mesh = model.geom_dataid[geom]
    first = model.mesh_vertadr[mesh]
    points = model.mesh_vert[first:first + model.mesh_vertnum[mesh]]
    start = model.mesh_faceadr[mesh]
    faces = model.mesh_face[start:start + model.mesh_facenum[mesh]]
    indices = faces.ravel().astype(np.uint32)
    # Lock boundaries to keep the separate livery regions joined. Preserve more
    # detail around the face and the small chest logo. Errors are in metres.
    name = model.mesh(mesh).name
    tolerance = 0.0005
    if name in {"Head_2_shell", "Trunk_jersey"}:
        tolerance = 0.00025
    elif name == "K1logo_logo":
        tolerance = 0.00008
    # Decimation can drop an entire thin or disconnected detail even if the
    # local error metric is small. Keep the affected sensor and hip parts exact.
    if name == "Head_2_joint" or name.endswith("_Hip_Pitch_shell"):
        compact, length = indices, len(indices)
    else:
        compact = np.empty_like(indices)
        length = meshopt.simplify(
            compact, indices, points, target_index_count=min(150, len(indices)),
            target_error=tolerance,
            options=meshopt.SIMPLIFY_LOCK_BORDER | meshopt.SIMPLIFY_ERROR_ABSOLUTE,
        )
    ordered = np.empty(length, dtype=np.uint32)
    meshopt.optimize_vertex_cache(ordered, compact[:length], vertex_count=len(points))
    keep, remap = np.unique(ordered, return_inverse=True)
    if not 0 < len(keep) <= 65535:
        raise ValueError(f"Unexpected size for {model.mesh(mesh).name}")
    # mjModel stores mesh vertices recentered and rotated onto principal axes.
    # Undo ONLY that local transform: the live body transform belongs to the UI.
    rotation = np.empty(9)
    mj.mju_quat2Mat(rotation, model.geom_quat[geom])
    matrix = rotation.reshape(3, 3).T
    positions = points[keep] @ matrix + model.geom_pos[geom]
    normals = model.mesh_normal[model.mesh_normaladr[mesh] + keep] @ matrix
    return positions.astype("<f4"), normals.astype("<f4"), remap.astype("<u2")


def export(model, notice):
    if model.nbody != 24 or model.nmesh != 44 or not np.array_equal(
        model.mesh_face, model.mesh_facenormal
    ):
        raise ValueError("Check K1 body, mesh and normal mapping after an upstream change")
    data = mj.MjData(model)
    mj.mj_resetDataKeyframe(model, data, model.key("ready").id)
    mj.mj_forward(model, data)
    trunk = data.xpos[model.body("Trunk").id]
    roots, nodes, meshes, views, accessors = [], [], [], [], []
    binary = bytearray()

    def accessor(values, *, bounds=False):
        is_index = values.ndim == 1
        entry = {
            "bufferView": len(views),
            "count": len(values),
            "componentType": 5123 if is_index else 5126,  # uint16, float32
            "type": "SCALAR" if is_index else "VEC3",
        }
        if bounds:
            entry.update(min=values.min(axis=0).tolist(), max=values.max(axis=0).tolist())
        views.append({
            "buffer": 0, "byteOffset": len(binary), "byteLength": values.nbytes,
            "target": 34963 if is_index else 34962,
        })
        binary.extend(values.tobytes())
        binary.extend(bytes(-len(binary) % 4))
        accessors.append(entry)
        return len(accessors) - 1

    # All bodies are siblings, as their live poses are absolute, not hierarchical.
    # Deliberately keep MuJoCo's Z-up coordinates in this internal GLB.
    for body in range(1, model.nbody):
        roots.append(len(nodes))
        children = []
        nodes.append({
            "name": model.body(body).name,
            "translation": (data.xpos[body] - trunk).tolist(),
            "rotation": data.xquat[body, [1, 2, 3, 0]].tolist(),  # xyzw
            "children": children,
        })
        for geom in np.flatnonzero(model.geom_bodyid == body):
            if model.geom_type[geom] != mj.mjtGeom.mjGEOM_MESH:
                continue
            points, normals, indices = simplify(model, geom)
            name = model.mesh(model.geom_dataid[geom]).name
            children.append(len(nodes))
            nodes.append({"name": name, "mesh": len(meshes)})
            primitive = {
                "attributes": {
                    "POSITION": accessor(points, bounds=True),
                    "NORMAL": accessor(normals),
                },
                "indices": accessor(indices),
                "material": int(model.geom_matid[geom]),
            }
            meshes.append({"name": name, "primitives": [primitive]})
    upstream = f"https://github.com/NUbots/NUSim/tree/{sources.NUSIM}"
    document = {
        "asset": {
            "version": "2.0", "generator": "PAcmaHS sim/k1/tools/export_k1.py",
            "copyright": notice,
            "extras": {
                "nusim": sources.NUSIM,
                "source": f"{upstream}/mujoco/models/k1",
                "up": "+Z", "forward": "+X", "origin": "Trunk",
            },
        },
        "scene": 0, "scenes": [{"nodes": roots}], "nodes": nodes, "meshes": meshes,
        "materials": [material(model, index) for index in range(model.nmat)],
        "buffers": [{"byteLength": len(binary)}], "bufferViews": views, "accessors": accessors,
    }
    header = json.dumps(document, allow_nan=False, separators=(",", ":")).encode()
    header += b" " * (-len(header) % 4)
    size = 28 + len(header) + len(binary)  # 12-byte GLB header, two 8-byte chunk headers
    return (
        struct.pack("<4sIII4s", b"glTF", 2, size, len(header), b"JSON")
        + header + struct.pack("<I4s", len(binary), b"BIN\0") + binary
    )


def main():
    with tempfile.TemporaryDirectory() as temp, chdir(temp):
        sources.extract()  # verifies the pinned SHA-256 before extraction
        model = mj.MjModel.from_xml_path(str(sources.MODEL / "K1_22dof.xml"))
        notice = (sources.MODEL / "LICENSE.booster_assets").read_text(encoding="utf-8")
        notice += "\n" + Path("licenses/NUSim").read_text(encoding="utf-8")
        glb = export(model, notice)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_bytes(glb)
    print(f"{OUT}: {len(glb):,} bytes")


if __name__ == "__main__":
    main()

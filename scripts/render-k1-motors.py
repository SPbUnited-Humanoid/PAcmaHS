"""Bake the official K1 visual mesh and projected housing zones, not a hand-drawn robot.

Usage: python scripts/render-k1-motors.py path/to/booster_assets; needs NumPy, SciPy, Pillow.
The generated files are bundled and need no renderer, GPU, or network on users' computers.
"""

import json
import sys
from pathlib import Path
import xml.etree.ElementTree as ET

import numpy as np
from PIL import Image, ImageDraw
from scipy.spatial import ConvexHull
from scipy.spatial.transform import Rotation

src = Path(sys.argv[1]) / "robots/K1"
out = Path(__file__).resolve().parents[1] / "src/motors/assets"
xml = ET.parse(src / "K1_22dof_parallel.xml")
files = {m.get("name"): m.get("file") for m in xml.findall("asset/mesh")}
geometry, centers, axes = [], {}, {}


def vec(element, key, default="0 0 0"):
    return np.fromstring(element.get(key, default), sep=" ")


def walk(body, rotation, origin):
    origin = origin + rotation @ vec(body, "pos")
    assert body.get("quat") is None or not list(body.iter("geom"))
    joint = body.find("joint")
    if joint is not None and joint.get("axis"):
        name = joint.get("name")
        centers[name] = origin.copy()
        axis = vec(joint, "axis")
        axes[name] = rotation @ axis
        # Slightly lowered arms, leaving enough room to inspect the lower body.
        angle = (-0.68 if "left" in name else 0.68) if "shoulder_roll" in name else 0.0
        rotation = rotation @ Rotation.from_rotvec(angle * axis).as_matrix()
    for geom in body.findall("geom[@mesh][@group='1']"):
        assert geom.get("pos") is None and geom.get("quat") is None
        path = src / "meshes" / files[geom.get("mesh")]
        record = np.dtype([("normal", "<f4", 3), ("v", "<f4", (3, 3)), ("flag", "<u2")])
        triangles = np.fromfile(path, dtype=record, offset=84)["v"] @ rotation.T + origin
        geometry.append(triangles)
    for child in body.findall("body"):
        walk(child, rotation, origin)


walk(xml.find("worldbody/body"), np.eye(3), np.zeros(3))
tri = np.concatenate(geometry)
# Orthographic front view, slightly above and to one side for readable joint shapes.
towards = np.array([1.0, -0.09, 0.07])
towards /= np.linalg.norm(towards)
right = np.cross([0, 0, 1], towards)
right /= np.linalg.norm(right)
up = np.cross(towards, right)
basis = np.stack([right, -up, towards], axis=1)
points = tri @ basis
lo = points[:, :, :2].min(axis=(0, 1))
hi = points[:, :, :2].max(axis=(0, 1))
w, h = 480, 720
scale = min((w - 16) / (hi[0] - lo[0]), (h - 16) / (hi[1] - lo[1]))
offset = (np.array([w, h]) - (hi + lo) * scale) / 2


def project(xyz):
    return (xyz @ basis)[:, :2] * scale + offset


norm = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
norm /= np.maximum(np.linalg.norm(norm, axis=1, keepdims=True), 1e-12)
lit = np.clip(norm @ np.array([0.72, -0.38, 0.59]), -1, 1)
bright = 132 + 74 * lit
colors = np.clip(np.column_stack([bright * 0.93, bright, bright * 1.04]), 0, 255).astype(int)
im = Image.new("RGBA", (w * 2, h * 2))
draw = ImageDraw.Draw(im)
pix = np.rint((points[:, :, :2] * scale + offset) * 2).astype(int)
for i in np.argsort(points[:, :, 2].mean(axis=1)):
    draw.polygon(pix[i].flatten().tolist(), fill=tuple(colors[i]))
im.resize((w,h), Image.Resampling.LANCZOS).save(out / "k1-front.png", optimize=True)

# Envelopes follow the projected local CAD surface around each drive axis.
# No individual vendor motor CAD/SKU is published. Clip the body mesh cloud
# to an axial neighbourhood instead of asserting these are exact motor shells.
# STL facets can span an entire smooth housing and place almost no vertices
# inside a cross-section. Sample the interiors so a flat end cap does not
# collapse to a two-pixel line. Only triangles near the current drive matter.
tri_min, tri_max = tri.min(axis=1), tri.max(axis=1)
def surface_points(center):
    local = tri[((tri_max >= center-.065) & (tri_min <= center+.065)).all(axis=1)]
    # Four evenly spaced subdivisions of each facet, including its boundary.
    parts = [((4-i-j)*local[:,0] + i*local[:,1] + j*local[:,2])/4
             for i in range(5) for j in range(5-i)]
    return np.concatenate(parts)
result = []
for motor in xml.findall("actuator/motor"):
    name = motor.get("joint")
    center, axis = centers[name], axes[name]
    radius, half_length = (0.028, 0.022) if any(s in name for s in ("head", "shoulder", "elbow")) else (0.04, 0.026)
    if "elbow_yaw" in name:
        radius = 0.036
    vertices = surface_points(center)
    rel = vertices - center
    along = rel @ axis
    distance = np.linalg.norm(rel - along[:, None] * axis, axis=1)
    nearby = vertices[(np.abs(along) <= half_length) & (distance <= radius)]
    assert len(nearby) >= 6, name
    xy = project(nearby)
    contour = xy[ConvexHull(xy).vertices]
    # Correctly placed even for hidden parts. In the parallel model these are
    # the two physical drives in the shank, not the two virtual foot hinges.
    center2d = project(center[None, :])[0].round(1).tolist()
    path = "M" + "L".join(",".join(f"{v:.1f}" for v in p) for p in contour) + "Z"
    result.append(dict(joint=name, x=center2d[0], y=center2d[1], path=path))
assert len(result) == 22
(out / "zones.json").write_text(json.dumps(result, indent=2) + "\n")

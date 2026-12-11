#!/usr/bin/env python3
"""Generate the PAcmaHS K1 front SVG directly from the pinned NUSim MJCF/STL.
Uses NumPy, MuJoCo, Shapely 2.x and a C++17 compiler. All intermediate
geometry is 2-D polygons with analytical depth clipping, never images.
"""
import argparse
from collections import defaultdict
import json
import math
from pathlib import Path
import re
import subprocess
import tempfile
from xml.sax.saxutils import escape

import mujoco as mj
import numpy as np
from shapely import Polygon, union_all
from shapely.validation import make_valid

COLORS = {'k1_jersey': '#353b49', 'k1_shell': '#545f70', 'k1_joint': '#262e3b',
          'k1_accent': '#f46c20', 'k1_logo': '#202936'}
FRAME = (1482, 2236)
PADDING, HEIGHT = 38, 2160
PRECISION, SIMPLIFY = 0.002, 0.18
CAP_IDS = {'Left_Arm_2_accent': 3, 'Right_Arm_2_accent': 7}


def polygons(shape):
    if shape.geom_type == "Polygon":
        if not shape.is_empty:
            yield shape
    elif hasattr(shape, "geoms"):
        for sub in shape.geoms:
            yield from polygons(sub)


def path(shape):
    def ring(r):
        return "M" + "L".join(f"{x:.3f} {y:.3f}" for x, y in list(r.coords)[:-1]) + "Z"
    return "".join(ring(p.exterior) + "".join(ring(h) for h in p.interiors)
                   for p in polygons(shape) if p.area >= 0.08)


def assembly(xml, atlas):
    model = mj.MjModel.from_xml_path(str(xml.resolve()))
    d = mj.MjData(model)
    mj.mj_resetDataKeyframe(model, d, model.key('ready').id)
    for name, value in [('Left_Shoulder_Roll', -1.18), ('Right_Shoulder_Roll', 1.18)]:
        d.qpos[model.joint(name).qposadr[0]] = value
    mj.mj_forward(model, d)
    parts = []
    for i in range(model.ngeom):
        if model.geom_type[i] != mj.mjtGeom.mjGEOM_MESH or model.geom_group[i] != 1:
            continue
        m = model.geom_dataid[i]
        j, n = model.mesh_vertadr[m], model.mesh_vertnum[m]
        k, count = model.mesh_faceadr[m], model.mesh_facenum[m]
        vertices = model.mesh_vert[j:j+n].astype(float) @ d.geom_xmat[i].reshape(3,3).T + d.geom_xpos[i]
        material = model.material(model.geom_matid[i]).name if model.geom_matid[i] >= 0 else 'k1_shell'
        name = re.sub(r'[^a-zA-Z0-9_-]', '-', model.mesh(m).name)
        body = model.body(model.geom_bodyid[i]).name
        parts.append((name, body, COLORS.get(material, COLORS['k1_shell']),
                      vertices, model.mesh_face[k:k+count]))
    samples = np.concatenate([p[3] for p in parts])
    lo, hi = samples.min(axis=0), samples.max(axis=0)
    scale = HEIGHT / (hi[2] - lo[2])
    if len(parts) != 44 or model.njnt - 1 != 22 or (math.ceil((hi[1]-lo[1])*scale + 2*PADDING), HEIGHT+2*PADDING) != FRAME:
        raise ValueError("Unexpected K1 asset, pose, or SVG frame.")
    expected = atlas["svgTransform"]
    if atlas["viewBox"] != [0, 0, *FRAME] or not np.allclose(
        [lo[1], hi[2], scale, PADDING],
        [expected["minY"], expected["maxZ"], expected["scale"], expected["padding"]],
        atol=1e-8, rtol=0,
    ):
        raise ValueError("Projection no longer agrees with the 22-motor atlas.")
    faces = []
    for i, (_, _, _, v, triangle) in enumerate(parts):
        proj = np.column_stack(((v[:,1]-lo[1])*scale+PADDING,
                                (hi[2]-v[:,2])*scale+PADDING, v[:,0]))
        faces.append(np.column_stack((np.full(len(triangle), i), proj[triangle].reshape(-1,9))))
    return parts, faces


def project(faces, helper, temp):
    source, result = temp / "projected-triangles.tsv", temp / "visible-polygons.tsv"
    with source.open("w") as f:
        for triangles in faces:
            np.savetxt(f, triangles, fmt=["%d", *["%.10f"]*9])
    with source.open("rb") as f, result.open("wb") as out:
        subprocess.run([helper], stdin=f, stdout=out, check=True)
    groups = defaultdict(list)
    with result.open() as f:
        for line in f:
            data = np.fromstring(line, sep=" ")
            p = Polygon(data[1:].reshape(-1,2))
            if p.area >= 1e-8:
                groups[int(data[0])].extend(polygons(p if p.is_valid else make_valid(p)))
    print(f"Vector clipping: {sum(map(len, groups.values())):,} fragments", flush=True)
    return {i: union_all(p, grid_size=PRECISION) for i, p in groups.items()}


def svg_for(parts, visible, drive_data):
    drive = {p["id"]: p for p in drive_data["parts"]}
    if drive_data["viewBox"] != [0, 0, *FRAME]:
        raise ValueError("Motor paths aren't in the SVG frame.")
    silhouette = union_all(list(visible.values()), grid_size=PRECISION)
    print("Projected silhouette bounds:", silhouette.bounds, flush=True)
    # Merge numerical gaps below the linework tolerance; not a pixel operation.
    clean = lambda p: p.buffer(0.06).buffer(-0.06).simplify(SIMPLIFY, preserve_topology=True)
    silhouette = clean(silhouette)
    svg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1482 2236" role="img" aria-labelledby="title desc">',
        '<title id="title">Booster K1 — front orthographic view</title>',
        '<desc id="desc">NUSim ready pose with shoulders opened by 0.12 rad; projected orthographically from the official STL meshes using vector occlusion. View from +X, screen right is robot left. No labels or background.</desc>',
        f'<path id="robot-outline" fill="#343d4c" stroke="#7890a6" stroke-width="4" stroke-linejoin="round" fill-rule="evenodd" d="{path(silhouette)}"/>',
        '<g id="robot-parts" fill-rule="evenodd" stroke="#1b2230" stroke-width="2.8" stroke-linejoin="round">',
    ]
    n = 0
    for i, (name, body, color, *_rest) in enumerate(parts):
        if i not in visible:
            continue
        d = path(clean(visible[i]))
        if name in CAP_IDS:
            # This exact mesh-derived contour is also the interactive path.
            recorded = drive[CAP_IDS[name]]["pathSvg"]
            pts = np.array(re.findall(r"-?\d+(?:\.\d+)?", recorded), dtype=float).reshape(-1,2)
            cap = Polygon(pts)
            # NUSim's accent mesh is an orange trim ring. Keep the proven
            # solid CAD cap (also the click target), not the ring's silhouette.
            shoulder = union_all([visible[j] for j, part in enumerate(parts)
                                  if j in visible and part[1] == body], grid_size=PRECISION)
            uncovered = cap.difference(shoulder.buffer(0.1)).area / cap.area
            print(name, "outside visible shoulder", f"{uncovered:.5%}", flush=True)
            if uncovered > 0.01:
                raise ValueError(f"{name} no longer agrees with the motor overlay.")
            d = recorded
        if d:
            n += 1
            # The live panel draws the only shoulder outline, on the same path.
            stroke = ' stroke="none"' if name in CAP_IDS else ""
            svg.append(f'<path id="part-{name}" data-body="{escape(body)}" fill="{color}"{stroke} d="{d}"/>')
    print(f"Vector SVG: {n} visible mesh parts", flush=True)
    return "\n".join([*svg, "</g>", "</svg>"]) + "\n"


def verify_depth_clip(helper):
    # The second triangular face crosses the first at x=.5. Test actual
    # depth ordering, not a painter's ordering of complete parts.
    samples = (
        ("0 0 0 0 1 0 0 0 1 0\n1 0 0 -.5 1 0 .5 0 1 -.5\n", {0: .375, 1: .125}),
        ("0 0 0 0 1 0 0 0 1 0\n1 0 0 0 1 0 0 0 1 0\n", {0: .5}),
    )
    for source, expected in samples:
        actual = defaultdict(float)
        for line in subprocess.check_output([helper], input=source, text=True).splitlines():
            data = np.fromstring(line, sep=" ")
            actual[int(data[0])] += Polygon(data[1:].reshape(-1, 2)).area
        if actual.keys() != expected.keys() or any(
            abs(actual[i] - v) > 1e-8 for i, v in expected.items()
        ):
            raise ValueError(f"Depth clipping: expected {expected}, got {dict(actual)}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mjcf", type=Path)
    parser.add_argument("drive_parts", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--cxx", default="c++")
    args = parser.parse_args()
    atlas = json.loads(args.drive_parts.with_name("zones.json").read_text())
    parts, faces = assembly(args.mjcf, atlas)
    with tempfile.TemporaryDirectory(prefix="pacmahs-k1-vector-") as directory:
        temp = Path(directory)
        helper = temp / "clip"
        helper_source = Path(__file__).with_name("k1-vector-clip.cpp")
        subprocess.run([args.cxx, "-O3", "-std=c++17", helper_source, "-o", helper], check=True)
        verify_depth_clip(helper)
        visible = project(faces, helper, temp)
        svg = svg_for(parts, visible, json.loads(args.drive_parts.read_text()))
        args.output.write_text(svg)


if __name__ == "__main__":
    main()

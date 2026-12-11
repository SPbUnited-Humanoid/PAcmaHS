#!/usr/bin/env python3
"""Project Booster K1 motor rotation-axis points into the PAcmaHS SVG's frame.

Dependencies: mujoco and numpy. The official and NUSim MJCFs must be loaded
from their source directories (with mesh paths intact). No manual shape
inference is done: an axis point is not a motor outline or a casing centroid.
"""
import argparse
import json
import math
from pathlib import Path
import xml.etree.ElementTree as ET

import mujoco as mj
import numpy as np


POSE_ROLL_RAD = 1.18
MOTOR_HEIGHT = 492.0
STAGE_WIDTH = 480.0
STAGE_TOP = 112.0
PADDING = 38.0
MAX_H = 2160.0

SERIAL_NAMES = (
    "AAHead_yaw", "Head_pitch",
    "ALeft_Shoulder_Pitch", "Left_Shoulder_Roll", "Left_Elbow_Pitch", "Left_Elbow_Yaw",
    "ARight_Shoulder_Pitch", "Right_Shoulder_Roll", "Right_Elbow_Pitch", "Right_Elbow_Yaw",
    "Left_Hip_Pitch", "Left_Hip_Roll", "Left_Hip_Yaw", "Left_Knee_Pitch",
    None, None,
    "Right_Hip_Pitch", "Right_Hip_Roll", "Right_Hip_Yaw", "Right_Knee_Pitch",
    None, None,
)
ANKLE_IDS = {14, 15, 20, 21}
EXPECTED_JOINTS = (
    "aahead_yaw_joint", "aahead_pitch_joint",
    *[f"{prefix}{side}_{suffix}_joint" for side in ("left", "right")
      for prefix,suffix in (("aa","shoulder_pitch"), ("","shoulder_roll"), ("","elbow_pitch"), ("","elbow_yaw"))],
    *[f"{side}_{suffix}_joint" for side in ("left", "right")
      for suffix in ("hip_pitch", "hip_roll", "hip_yaw", "knee_pitch", "ankle_drive_a", "ankle_drive_b")],
)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def set_joint(model, data, name, value):
    data.qpos[model.joint(name).qposadr[0]] = value


def mesh_bounds(model, data):
    lo = np.full(3, np.inf)
    hi = np.full(3, -np.inf)
    for i in range(model.ngeom):
        if model.geom_type[i] != mj.mjtGeom.mjGEOM_MESH or model.geom_group[i] != 1:
            continue
        j = model.geom_dataid[i]
        start, size = model.mesh_vertadr[j], model.mesh_vertnum[j]
        vertices = model.mesh_vert[start:start+size].astype(float)
        vertices = vertices @ data.geom_xmat[i].reshape(3, 3).T + data.geom_xpos[i]
        lo = np.minimum(lo, np.min(vertices, axis=0))
        hi = np.maximum(hi, np.max(vertices, axis=0))
    require(np.all(np.isfinite(lo)) and np.all(hi > lo), "invalid reference bounds")
    return lo, hi


def r(value):
    return float(round(value, 6))


def run(nusim, official, svg):
    nm = mj.MjModel.from_xml_path(str(nusim))
    nd = mj.MjData(nm)
    mj.mj_resetDataKeyframe(nm, nd, nm.key("ready").id)
    set_joint(nm, nd, "Left_Shoulder_Roll", -POSE_ROLL_RAD)
    set_joint(nm, nd, "Right_Shoulder_Roll", POSE_ROLL_RAD)
    mj.mj_forward(nm, nd)
    lo, hi = mesh_bounds(nm, nd)
    scale = MAX_H / (hi[2] - lo[2])
    w = math.ceil((hi[1] - lo[1]) * scale + 2 * PADDING)
    h = int(MAX_H + 2 * PADDING)
    # Use one uniform scale; same dimensions, no crop/mirror/rotation.
    panel_scale = MOTOR_HEIGHT / h
    width = w * panel_scale
    stage_left = (STAGE_WIDTH - width) / 2

    def svg_point(v):
        return np.array([(v[1] - lo[1]) * scale + PADDING, (hi[2] - v[2]) * scale + PADDING])

    if svg:
        root = ET.parse(svg).getroot()
        require(np.array_equal(np.fromstring(root.get("viewBox"), sep=" "), [0, 0, w, h]),
                "reference SVG has a different frame")
        anchors = root.find("{*}g[@id='joint-anchors']")
        require(anchors is not None, "reference SVG has no checkable joint-anchors")
        count = 0
        for anchor in anchors.findall("{*}circle"):
            j = nm.joint(anchor.get("id").removeprefix("joint-")).id
            actual = svg_point(nd.xanchor[j])
            recorded = [float(anchor.get(k)) for k in ("cx", "cy")]
            require(np.max(np.abs(actual - recorded)) <= 0.00051,
                    f"reference SVG differs at {anchor.get('id')}: {actual} vs {recorded}")
            count += 1
        require(count == 22, "reference SVG must expose all 22 serial reference points")

    pm = mj.MjModel.from_xml_path(str(official))
    pd = mj.MjData(pm)
    # Both files share the same model frame (X forward, left +Y, Z up) and joint origins
    # above the ankle. Reapply the same rigid root pose and same common hinge angles.
    pd.qpos[:7] = nd.qpos[:7]
    for name in SERIAL_NAMES:
        if name is None:
            continue
        id = SERIAL_NAMES.index(name)
        pd.qpos[pm.joint(EXPECTED_JOINTS[id]).qposadr[0]] = nd.qpos[nm.joint(name).qposadr[0]]
    mj.mj_forward(pm, pd)
    official_names = [pm.joint(pm.actuator_trnid[i,0]).name for i in range(pm.nu)]
    require(tuple(official_names) == EXPECTED_JOINTS, "unexpected motor ID/order in official parallel model")
    motor_data = []
    common_errors = []
    common_axis_errors = []
    for id, name in enumerate(official_names):
        j = pm.joint(name).id
        pw = pd.xanchor[j]
        a = pd.xaxis[j]
        if SERIAL_NAMES[id]:
            jn = nm.joint(SERIAL_NAMES[id]).id
            common_errors.append(float(np.linalg.norm(pw - nd.xanchor[jn])))
            common_axis_errors.append(float(np.linalg.norm(a - nd.xaxis[jn])))
        else:
            require(id in ANKLE_IDS, f"unmapped common actuator {id}")
            b = pm.body(pm.jnt_bodyid[j]).id
            require(pm.body(b).name.endswith(name.removesuffix("_joint").removeprefix("left_").removeprefix("right_")+"_body"),
                    f"ankle {name} isn't on expected actuator mount")
        uv = svg_point(pw)
        px, py = uv * panel_scale + [stage_left, STAGE_TOP]
        require(0 < uv[0] < w and 0 < uv[1] < h, f"out of image: motor {id}")
        motor_data.append(dict(id=id, joint=name, x=r(px), y=r(py),
                               svg=[r(v) for v in uv],
                               center_m=[r(v) for v in pw], axis_xyz=[r(v) for v in a],
                               geometry="axis-only"))
    # Independent comparisons of the shared coordinate frame, not approximate previous UI circles.
    require(max(common_errors) < 1e-7, f"common motor mount mismatch: {common_errors} m")
    require(max(common_axis_errors) < 1e-7, f"common motor axis orientation mismatch: {common_axis_errors}")
    for knee, a, b, foot in ((13,14,15,"Left_Ankle_Pitch"),(19,20,21,"Right_Ankle_Pitch")):
        row_k, row_a, row_b = (motor_data[i] for i in (knee,a,b))
        foot_world = nd.xanchor[nm.joint(foot).id]
        require(row_k["center_m"][2] > row_a["center_m"][2] > row_b["center_m"][2] > foot_world[2],
                f"parallel actuators must be distinct and between knee and virtual ankle ({a}/{b})")
        require(abs(row_a["center_m"][1] - row_b["center_m"][1]) > .03,
                f"parallel actuators have been erroneously collapsed/averaged ({a}/{b})")
    for left,right in ((2,6),(3,7),(4,8),(5,9),*zip(range(10,16),range(16,22))):
        l,r0 = motor_data[left],motor_data[right]
        require(l["x"] > r0["x"] and math.isclose(l["y"],r0["y"],abs_tol=.01),
                f"bad orientation or correspondence L/R: {left}/{right}")
    return dict(pose="NUSim ready; Left_Shoulder_Roll=-1.18, Right_Shoulder_Roll=1.18",
                camera="orthographic from +X, screen right is robot left (+Y)",
                viewBox=[0, 0, w, h],
                svgTransform=dict(minY=float(lo[1]), maxZ=float(hi[2]), scale=float(scale), padding=PADDING),
                image=dict(x=stage_left, y=STAGE_TOP, width=width, height=MOTOR_HEIGHT),
                authority=dict(physicalAxes="BoosterRobotics/booster_assets:12a97516f57469078707afb587a5f84c1cb110d1/robots/K1/K1_22dof_parallel.xml",
                               poseAndFrame="NUbots/NUSim:37f2b3fd806308291facc4d465dce45d39e10810/mujoco/models/k1/K1_22dof.xml",
                               covers="none: coordinates are axis points, not CAD housings"),
                crossChecks=dict(commonActuators=len(common_errors), maxAnchorDifference_m=max(common_errors),
                                 maxAxisVectorDifference=max(common_axis_errors), checkedSvg=bool(svg)),
                motors=motor_data)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("nusim", type=Path)
    ap.add_argument("official_parallel", type=Path)
    ap.add_argument("--check-svg", type=Path)
    ap.add_argument("--output", type=Path, required=True)
    arg = ap.parse_args()
    result = run(arg.nusim, arg.official_parallel, arg.check_svg)
    arg.output.write_text(json.dumps(result, indent=2) + "\n")

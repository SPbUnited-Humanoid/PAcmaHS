"""Fetch only at build time. Fail closed if upstream inputs or the K1 mapping change."""
import hashlib
from io import BytesIO
import math
from pathlib import Path
import re
import tarfile
from urllib.request import urlopen
import xml.etree.ElementTree as ET

NUSIM = "e0ad41850a0f01b5435cf8920892fbe5c577dca9"
BOOSTER = "12a97516f57469078707afb587a5f84c1cb110d1"
ROOT = Path("upstream")
MODEL = ROOT / "models/k1"


def download(url, digest):
    with urlopen(url, timeout=90) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Unexpected digest for {url}")
    return data


def extract():
    data = download(f"https://codeload.github.com/NUbots/NUSim/tar.gz/{NUSIM}",
                    "00096742ae56b3ffb236f91d04fa6fa517ce746cfec716691fe2671dd0035999")
    Path("licenses").mkdir()
    with tarfile.open(fileobj=BytesIO(data)) as archive:
        for member in archive:
            if not member.isfile():
                continue
            path = Path(member.name).relative_to(f"NUSim-{NUSIM}")
            if str(path) == "LICENSE":
                out = Path("licenses/NUSim")
            elif path.parts[0] == "mujoco" and path.parts[1] in ("shared", "config", "module", "models"):
                if path.name.startswith("ball_001") or path.suffix == ".png":
                    continue
                out = ROOT / path.relative_to("mujoco")
            else:
                continue
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(archive.extractfile(member).read())


def xml(data):
    # MJCF comments in the pinned asset contain double hyphens.
    return ET.fromstring(re.sub(rb"<!--.*?-->", b"", data, flags=re.S))


def verify():
    base = f"https://raw.githubusercontent.com/BoosterRobotics/booster_assets/{BOOSTER}/robots/K1/K1_22dof."
    reference = xml(download(base + "xml", "1f1a1cdd451f777600c66fc30ad8d7537198ee7bc51f8ed20d67a51b5001a651"))
    urdf = xml(download(base + "urdf", "834e17faf4681e5fcae116130a9da6d81b696c7f8278b95f281cec0551ca6124"))
    sim = xml((MODEL / "K1_22dof.xml").read_bytes())
    joints = sim.findall(".//joint[@axis]")
    official = reference.findall(".//joint[@axis]")
    assert len(joints) == len(official) == 22
    ready = list(map(float, sim.find(".//key[@name='ready']").get("qpos").split()))
    assert ready[:7] == [0, 0, 0.555, 1, 0, 0, 0]
    assert ready[7:] == [0, 0, 0, -1.3, 0, 0, 0, 1.3] + [0] * 14
    for i, (joint, ref) in enumerate(zip(joints, official)):
        name = ref.get("name").removesuffix("_joint").removeprefix("aa")
        assert name == joint.get("name").lower().lstrip("a")
        assert joint.get("axis") == ref.get("axis")
        assert (joint.get("range") == ref.get("range")) == (i in (14, 15, 20, 21))
        lo, hi = map(float, ref.get("range").split())
        assert lo <= ready[i + 7] <= hi
    for side in ("left", "right"):
        for model, suffix in ((reference, "ankle_roll"), (sim, "foot")):
            sole = model.find(f".//body[@name='{side}_{suffix}_link']/geom[@type='box']")
            assert sole.get("size") == "0.09 0.035 0.018" and sole.get("pos") == "0.026 0 -0.02"
    camera = sim.find(".//body[@name='Head_2']/camera[@name='head']")
    origin = urdf.find("joint[@name='head_booster_stereo_rgb_joint']/origin")
    assert camera.get("pos") == origin.get("xyz")
    assert origin.get("rpy") == "-1.570796 0 -1.570796"
    assert camera.get("xyaxes").split() == "0 -1 0 0 0 1".split()


def soccer_ball():
    # Keep the collision sphere, mass and contact pair. Replace the separately
    # sourced NUpbr artwork with twelve visual patches on an icosahedron.
    scene = MODEL / "k1_scene_robocup_middle.xml"
    root = xml(scene.read_bytes())
    for parent, key in (("asset", "mesh[@name='ball_visual']"),
                        ("asset", "texture[@name='ball_tex']"),
                        ("asset", "material[@name='ball_tex_mat']"),
                        ("worldbody/body[@name='ball']", "geom[@mesh='ball_visual']")):
        node = root.find(parent)
        node.remove(node.find(key))
    ball = root.find(".//geom[@name='ball']")
    ball.set("group", "1")
    ball.set("rgba", "0.95 0.95 0.95 1")
    body = root.find(".//body[@name='ball']")
    phi = (1 + math.sqrt(5)) / 2
    for i in range(3):
        for a in (-1, 1):
            for b in (-phi, phi):
                vertex = [0, a, b]
                axis = vertex[i:] + vertex[:i]
                center = [v * 0.0738 / math.hypot(*axis) for v in axis]
                ET.SubElement(body, "geom", type="ellipsoid", size="0.025 0.025 0.0055",
                              pos=" ".join(map(str, center)), zaxis=" ".join(map(str, axis)),
                              rgba="0.02 0.02 0.02 1", group="1", mass="0",
                              contype="0", conaffinity="0")
    ET.ElementTree(root).write(scene)


if __name__ == "__main__":
    extract()
    verify()
    soccer_ball()

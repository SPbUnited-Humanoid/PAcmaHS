"""Extract the pinned actor's float32 tensors without executing any TorchScript or pickle."""
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile

BASE = "https://raw.githubusercontent.com/BoosterRobotics/booster_deploy/7bb1462e2ac742eba5c01659b815e2e99fbe617f/"
COUNTS = [690 * 512, 512, 512 * 256, 256, 256 * 128, 128, 128 * 20, 20]


def download(url, digest):
    with urlopen(url, timeout=30) as response:
        payload = response.read()
    if sha256(payload).hexdigest() != digest:
        raise ValueError(f"{url}: unexpected SHA-256")
    return payload


pt = download(BASE + "tasks/locomotion/robots/k1/models/k1_walk.pt",
              "2d860167ed827e8d44cd65abd4c27f474904352bcb98c0cfa97c078f63e2fea5")
with ZipFile(BytesIO(pt)) as model:
    if model.read("exported_policy/byteorder") != b"little":
        raise ValueError("unexpected K1 actor tensor byte order")
    tensors = [model.read(f"exported_policy/data/{i}") for i in range(len(COUNTS))]
    if [len(t) for t in tensors] != [4 * count for count in COUNTS]:
        raise ValueError("unexpected K1 actor tensor dimensions")
    Path("walk_weights.f32").write_bytes(b"".join(tensors))

Path("licenses/booster_deploy").write_bytes(download(BASE + "LICENSE",
    "47d3bf4d0108359c1ac54bd4c5710a77efdac3741dfc02129f1a1a594b6d9c84"))

Path("licenses/booster-deploy-Apache-2.0.txt").write_bytes(download(
    "https://www.apache.org/licenses/LICENSE-2.0.txt",
    "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"))

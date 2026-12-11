"""Regenerate the deterministic Windows C descriptors from telemetry.idl."""

import argparse
import hashlib
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
VERSION = "0.10.5"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--idlc", default="idlc")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    tool = shutil.which(args.idlc)
    if tool is None:
        parser.error(f"Cannot find {args.idlc}")
    tool = str(Path(tool).resolve())
    version = subprocess.check_output([tool, "-v"], text=True).strip()
    if version != f"idlc (Eclipse Cyclone DDS) {VERSION}":
        parser.error(f"Requires Cyclone DDS {VERSION}, found {version}")

    schema = (ROOT / "telemetry.idl").read_text(encoding="utf-8")
    outputs = {"telemetry.idl.sha256": hashlib.sha256(schema.encode()).hexdigest() + "\n"}
    with tempfile.TemporaryDirectory(prefix="pacmahs-k1-idlc-") as directory:
        temp = Path(directory)
        (temp / "telemetry.idl").write_text(schema, encoding="utf-8")
        subprocess.run([tool, "telemetry.idl"], cwd=temp, check=True)
        for name in ("telemetry.c", "telemetry.h"):
            contents = (temp / name).read_text(encoding="utf-8")
            # Only the informational paths in the banner vary by checkout.
            contents = re.sub(r"^  File name: .*", f"  File name: {name}", contents, flags=re.M)
            contents = re.sub(r"^  Source: .*", "  Source: telemetry.idl", contents, flags=re.M)
            outputs[name] = contents.rstrip() + "\n"

    generated = ROOT / "generated"
    if not args.check:
        generated.mkdir(exist_ok=True)
    for name, contents in outputs.items():
        path = generated / name
        if args.check:
            if not path.is_file() or path.read_text(encoding="utf-8") != contents:
                raise SystemExit(f"{path} is stale; run generate-wire.py again")
        else:
            path.write_bytes(contents.encode())


if __name__ == "__main__":
    main()

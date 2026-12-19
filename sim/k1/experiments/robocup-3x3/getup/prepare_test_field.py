#!/usr/bin/env python3
"""Make a test-only untextured floor from the pinned NUSim K1 MJCF."""

import argparse
from hashlib import sha256
from pathlib import Path
import re
import xml.etree.ElementTree as ET


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    source = args.source.read_bytes()
    if sha256(source).hexdigest() != "52bc4e7a8397f12f8fff2fe37ac6be0cd57341a3bcdc7ecf2c885652da7f2395":
        raise ValueError("Unexpected NUSim K1 MJCF digest")
    root = ET.fromstring(re.sub(rb"<!--.*?-->", b"", source, flags=re.S))
    assets = root.find("asset")
    for mesh in assets.findall("mesh"):
        assets.remove(mesh)
    for body in root.iter("body"):
        for geom in body.findall("geom[@mesh]"):
            if not (geom.get("class") == "visual" or geom.get("contype") == "0"):
                raise ValueError("Refusing to remove a collision mesh")
            body.remove(geom)
    ET.SubElement(root.find("worldbody"), "geom", name="floor",
                  type="plane", size="5 5 .1", friction="1 .005 .0001")
    with args.destination.open("xb") as out:
        ET.ElementTree(root).write(out)


if __name__ == "__main__":
    main()

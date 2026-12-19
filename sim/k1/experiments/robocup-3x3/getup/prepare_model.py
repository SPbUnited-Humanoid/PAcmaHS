#!/usr/bin/env python3
"""Convert one checksum-pinned public B-Human ONNX file into raw LE float32."""

import argparse
from hashlib import sha256
from pathlib import Path

import onnx

MODEL_SHA256 = "44ee5ddb2b64c79b511ed0914ec40fee81b03987061b130ed17bf546e47cc486"
LAYERS = ((73, 256), (256, 128), (128, 128), (128, 22))


def extract(source):
    data = source.read_bytes()
    if sha256(data).hexdigest() != MODEL_SHA256:
        raise ValueError("Unexpected public B-Human K1 model SHA-256")
    model = onnx.load_model_from_string(data)
    if [node.op_type for node in model.graph.node] != ["Gemm", "Elu"] * 3 + ["Gemm"]:
        raise ValueError("Unexpected K1 get-up graph")
    arrays = {a.name: a for a in model.graph.initializer}
    payload = bytearray()
    for i, (n_in, n_out) in enumerate(LAYERS):
        for suffix, shape in (("weight", (n_out, n_in)), ("bias", (n_out,))):
            a = arrays[f"{2 * i}.{suffix}"]
            if a.data_type != onnx.TensorProto.FLOAT or tuple(a.dims) != shape or a.data_location:
                raise ValueError(f"{a.name}: unexpected tensor metadata")
            if len(a.raw_data) != 4 * (n_out * n_in if suffix == "weight" else n_out):
                raise ValueError(f"{a.name}: unexpected raw tensor size")
            payload.extend(a.raw_data)
    return bytes(payload)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("onnx", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    weights = extract(args.onnx)
    # This file is a build input, not a downloaded model saved in the project.
    with args.output.open("xb") as out:
        out.write(weights)
    print(f"{sha256(weights).hexdigest()}  {args.output}")


if __name__ == "__main__":
    main()

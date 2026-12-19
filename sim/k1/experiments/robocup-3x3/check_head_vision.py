"""Run the pinned actual RoboCup Ball model on genuine fixed-body camera frames.

This validates the camera/image/detector boundary without claiming ROS node,
3D ball localization or autonomous game/brain parity on this fixture.
"""
import argparse
import ast
import hashlib
import json
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort

SHA256 = "4410f04175bb3a7bc79ed7cfce2a5ab0e9c695be8cb488fbfd9d5619dc492005"
FILES = ['center_hidden_l', 'look_l', 'same_yaw_hidden_r', 'look_r']


def check(model, evidence):
    assert hashlib.sha256(model.read_bytes()).hexdigest() == SHA256, "Unexpected RoboCup detector"
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    network = ort.InferenceSession(str(model), sess_options=options, providers=["CPUExecutionProvider"])
    entry = network.get_inputs()[0]
    assert entry.shape == [1, 3, 320, 320] and entry.type == "tensor(float)"
    assert ast.literal_eval(network.get_modelmeta().custom_metadata_map["names"])[0] == "Ball"
    results = {}
    for key in FILES:
        frame = cv2.imread(str(evidence / (key+".jpg")), cv2.IMREAD_COLOR)
        h, w = frame.shape[:2]
        ratio = max(w, h) / 320.0
        resize_w, resize_h = int(w/ratio), int(h/ratio)
        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        padded = np.zeros((320, 320, 3), dtype=np.uint8)
        padded[:resize_h, :resize_w] = cv2.resize(rgb, (resize_w, resize_h))
        feed = np.ascontiguousarray(padded.transpose(2, 0, 1)[None], dtype=np.float32) / 255.0
        channels = network.run(None, {entry.name: feed})[0][0]
        boxes, confidence, names = [], [], []
        for candidate in channels.T:
            cls=int(np.argmax(candidate[4:]))
            score=float(candidate[4+cls])
            if score <= .2:
                continue
            x, y, dx, dy = candidate[:4]
            left, top = int((x-.5*dx)*ratio), int((y-.5*dy)*ratio)
            if left < 0 or left >= w or top < 0 or top >= h:
                continue
            bw = min(w-1, left+int(dx*ratio))-left
            bh = min(h-1, top+int(dy*ratio))-top
            if bw >= 3 and bh >= 3:
                boxes.append([left,top,bw,bh])
                confidence.append(score)
                names.append(cls)
        kept = np.array(cv2.dnn.NMSBoxes(boxes,confidence,.2,.4)).flatten() if boxes else []
        balls = [(confidence[k],boxes[k]) for k in kept if names[k] == 0]
        best = max(balls,default=(0.,None))
        results[key]=dict(raw_ball_confidence=float(np.max(channels[4])),
                          kept_ball_confidence=best[0],bounding_box_xywh=best[1])
    assert results["center_hidden_l"]["kept_ball_confidence"]==0
    assert results["same_yaw_hidden_r"]["kept_ball_confidence"]==0
    assert results["look_l"]["kept_ball_confidence"]>=.5
    assert results["look_r"]["kept_ball_confidence"]>=.5
    (evidence/"detector.json").write_text(json.dumps(results,indent=2)+"\n")
    print(json.dumps(results))


if __name__=="__main__":
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("model",type=Path)
    cli.add_argument("evidence",type=Path)
    args=cli.parse_args()
    check(args.model,args.evidence)

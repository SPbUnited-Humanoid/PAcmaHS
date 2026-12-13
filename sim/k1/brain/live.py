"""Publish live simulator sensors; emit only original RoboCup Move requests."""
from collections import deque
import json
import math
from threading import Thread
import time

import rclpy
from booster_msgs.msg import RpcReqMsg

from camera import CameraFeed
from scenario import SINK


def emit(**event):
    print("K1-LOOP " + json.dumps(event), flush=True)


class LiveTest(CameraFeed):
    def __init__(self, node, source):
        super().__init__(node)
        self.pending = deque(maxlen=32)
        self.source = source
        self.eof = False
        self.input_error = None
        self.last_sample = 0.0
        self.node.create_subscription(RpcReqMsg, SINK, self.handle_move, 10)

    def handle_move(self, message):
        if json.loads(message.header)["api_id"] != 2001:
            return
        body = json.loads(message.body)
        move = [body[key] for key in ("vx", "vy", "vyaw")]
        if not all(type(v) in (float, int) and math.isfinite(v) for v in move):
            return
        # Do not let a brain acting on its last observations keep a stale command alive.
        if not self.eof and time.monotonic() - self.last_sample < 0.25:
            emit(move=move)

    def receive(self):
        try:
            for line in self.source:
                self.pending.append((time.monotonic(), json.loads(line)))
        except (ValueError, OSError) as exc:
            self.input_error = exc
        finally:
            self.eof = True

    def run(self, scenario, vision, play, end_state):
        deadline = time.monotonic() + 30
        while not self.image.get_subscription_count() or not self.head.get_subscription_count():
            if time.monotonic() >= deadline or vision.poll() is not None:
                raise RuntimeError("live vision did not subscribe to simulator JPEG/head topics")
            rclpy.spin_once(self.node, timeout_sec=0.1)
        Thread(target=self.receive, daemon=True).start()
        emit(ready=True)
        last_status = last_referee = 0.0
        ns, phase = 0, "approach"
        processes = [vision, *scenario.processes]
        while not self.eof or self.pending:
            for proc in processes:
                if proc.poll() is not None:
                    raise RuntimeError(f"{proc.args[0]} exited ({proc.returncode}) during {phase}")
            if self.pending:
                arrived, msg = self.pending.popleft()
                sample = msg["sample"]
                extra = sample.keys() - {"ns", "head_pos", "head_quat", "rpy", "gyro",
                                         "acc", "q", "dq", "odom", "jpeg"}
                if extra or sample["ns"] <= ns:
                    raise ValueError(f"{phase}: nonmonotone/invalid sensor record: {extra}")
                ns, phase = sample["ns"], msg["phase"]
                self.publish(sample)
                self.last_sample = arrived
            now = time.monotonic()
            if now - last_referee >= 0.05:
                scenario.referee(end_state if phase == "finished" else play)
                last_referee = now
            rclpy.spin_once(self.node, timeout_sec=0.001)
            if now - last_status >= 0.1:
                score = max((obj.confidence for obj in self.received[-1].detected_objects
                             if obj.label == "Ball"), default=0) if self.received else None
                emit(phase=phase, ns=ns, detections=len(self.received), score=score,
                     decision=scenario.decisions[-1] if scenario.decisions else None,
                     game=scenario.states[-1] if scenario.states else None,
                     requested=scenario.velocities[-1] if scenario.velocities else None)
                last_status = now
        if self.input_error is not None:
            raise RuntimeError(f"invalid ROS sensor input during {phase}") from self.input_error

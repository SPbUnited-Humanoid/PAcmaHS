"""Short RGB replay at the ROS boundary. Only vision publishes detections."""
import base64
import json
import math
from pathlib import Path
import time

import rclpy
import yaml
from geometry_msgs.msg import Pose
from sensor_msgs.msg import CameraInfo, CompressedImage
from booster_interface.msg import LowState, MotorState, Odometer
from vision_interface.msg import Detections

FX = 224 / math.tan(math.radians(95.7) / 2)


class CameraFeed:
    def __init__(self, node):
        self.node = node
        self.head = node.create_publisher(Pose, "/head_pose", 10)
        self.info = node.create_publisher(CameraInfo, "/boostercamera/head/rgb/camera_info", 1)
        self.image = node.create_publisher(CompressedImage, "/sim/rgb/compressed", 1)
        self.low = node.create_publisher(LowState, "/low_state", 1)
        self.odom = node.create_publisher(Odometer, "/odometer_state", 1)
        self.received = []
        node.create_subscription(Detections, "/booster_soccer/detection", self.received.append, 10)

    def configure(self, template):
        cfg = yaml.safe_load(Path(template).read_text())
        cfg["camera"]["color_topic"] = "/sim/rgb/compressed"
        cfg["camera"]["intrin"].update(fx=FX, fy=FX, cx=272., cy=224.)
        # NUSim's head frame lies 80 mm above the pitch pivot. Camera axes are right/down/forward.
        cfg["camera"]["extrin"] = [[0., 0., 1., 0.060138], [-1., 0., 0., 0.0351],
                                   [0., -1., 0., 0.012774], [0., 0., 0., 1.]]
        cfg["ball_pose_estimator"]["radius"] = 0.0785
        cfg["use_depth"] = False
        path = Path("/tmp/vision.yaml")
        path.write_text(yaml.safe_dump(cfg))
        return str(path)

    def publish(self, s):
        head = Pose()
        head.position.x, head.position.y, head.position.z = s["head_pos"]
        q = head.orientation
        q.w, q.x, q.y, q.z = s["head_quat"]
        self.head.publish(head)
        low = LowState()
        low.imu_state.rpy, low.imu_state.gyro, low.imu_state.acc = s["rpy"], s["gyro"], s["acc"]
        low.motor_state_serial = [MotorState(q=q, dq=dq) for q, dq in zip(s["q"], s["dq"])]
        self.low.publish(low)
        x, y, theta = s["odom"]
        self.odom.publish(Odometer(x=x, y=y, theta=theta))
        if "jpeg" in s:
            msg = CompressedImage(format="jpeg", data=base64.b64decode(s["jpeg"]))
            msg.header.frame_id = "head_booster_stereo_rgb_link"
            msg.header.stamp = self.node.get_clock().now().to_msg()
            info = CameraInfo(width=544, height=448, header=msg.header)
            info.k = [FX, 0., 272., 0., FX, 224., 0., 0., 1.]
            self.info.publish(info)
            self.image.publish(msg)

class CameraTest(CameraFeed):
    def __init__(self, node, source):
        super().__init__(node)
        self.samples = [json.loads(line) for line in source]
        frames = sum("jpeg" in s for s in self.samples)
        if len(self.samples) != 400 or frames != 40:
            raise AssertionError(f"MuJoCo: expected 400 samples and 40 JPEGs; got {len(self.samples)} and {frames}")
        for i, sample in enumerate(self.samples, 1):
            if sample["ns"] != 20_000_000 * i:
                raise AssertionError(f"MuJoCo sample {i}: expected {20_000_000 * i} ns; got {sample['ns']}")
            extra = (sample.keys() - {"ns", "head_pos", "head_quat", "rpy", "gyro",
                                         "acc", "q", "dq", "odom", "jpeg"})
            if extra:
                raise AssertionError(f"MuJoCo sample {i}: unexpected non-sensor keys {extra}")

    def run(self, scenario, vision, play, end_state):
        deadline = time.monotonic() + 15
        while not self.image.get_subscription_count() or not self.head.get_subscription_count():
            assert time.monotonic() < deadline and vision.poll() is None, "vision did not subscribe"
            rclpy.spin_once(self.node, timeout_sec=0.1)
        for start, finish, state, expected in (
            (0, 100, play, "striker-chase"),
            (100, 250, play, "striker-find"),
            (250, 350, play, "striker-chase"),
            (350, 400, end_state, None),
        ):
            scenario.reset_observations()
            self.received.clear()
            for sample in self.samples[start:finish]:
                scenario.referee(state)
                self.publish(sample)
                end = time.monotonic() + 0.02
                while time.monotonic() < end:
                    rclpy.spin_once(self.node, timeout_sec=0.002)
            phase = f"samples {start + 1}..{finish}"
            for proc in [vision, *scenario.processes]:
                if proc.poll() is not None:
                    raise RuntimeError(f"{phase}: {proc.args[0]} exited ({proc.returncode})")
            if not self.received:
                raise AssertionError(f"vision {phase}: expected detections, received none")
            if scenario.states[-1:] != [(state, 0, 0)]:
                raise AssertionError(f"GC {phase}: expected {(state, 0, 0)}; received {scenario.states[-1:]}")
            scores = [max((obj.confidence for obj in msg.detected_objects if obj.label == "Ball"),
                          default=0) for msg in self.received]
            print(f"vision: {len(scores)} results, Ball >=50% in {sum(s >= 50 for s in scores)}, "
                  f"last decision={scenario.decisions[-1:]}, last Move={scenario.velocities[-1:]}", flush=True)
            if expected:
                chase = expected == "striker-chase"
                if scenario.decisions[-1:] != [expected] or (max(scores[-3:]) >= 50) != chase:
                    raise AssertionError(f"vision/brain {phase}: expected {expected} and Ball>=50% {chase}; "
                                         f"got {scenario.decisions[-3:]}, {scores[-3:]}")
                if chase and not any(vx > 0 for vx, _, _ in scenario.velocities):
                    raise AssertionError(f"brain {phase}: expected forward Move; got {scenario.velocities[-3:]}")
            else:
                scenario.check_stop()

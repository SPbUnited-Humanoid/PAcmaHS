"""RoboCup Demo's sensor adapter in one network-less Docker actor."""
import base64
from collections import deque
from contextlib import contextmanager, ExitStack
import json
import math
from pathlib import Path
import socket
import struct
import subprocess
import sys
from threading import Thread
import time

from booster_interface.msg import LowState, MotorState, Odometer, RawBytesMsg
from booster_msgs.msg import RpcReqMsg
from game_controller_interface.msg import GameControlData
from geometry_msgs.msg import Pose
import rclpy
from rclpy.parameter import Parameter
from rosgraph_msgs.msg import Clock
from sensor_msgs.msg import CameraInfo, CompressedImage
from std_msgs.msg import String
from vision_interface.msg import Detections
import yaml

SINK = "/sim/requests"
FX = 224 / math.tan(math.radians(95.7) / 2)
ROOT = Path("/soccer")


@contextmanager
def process(package, *args):
    binary = ROOT / f"install/{package}/lib/{package}/{package}_node"
    with open(f"/tmp/{package}.log", "w+") as log:
        proc = subprocess.Popen([binary, *args], stdout=log, stderr=subprocess.STDOUT)
        try:
            yield proc
        except BaseException:
            log.seek(0, 2)
            log.seek(max(0, log.tell() - 2300))
            print(f"{package}: {log.read()}", file=sys.stderr, flush=True)
            raise
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def emit(**data):
    print("DEMO " + json.dumps(data, allow_nan=False), flush=True)


def config(team, player):
    brain = yaml.safe_load(Path("src/brain/config/config.yaml").read_text())
    parameters = next(iter(brain.values()))["ros__parameters"]
    parameters["game"].update(team_id=team, player_id=player,
                              player_role="goal_keeper" if player == 3 else "striker",
                              number_of_players=3)
    odom_factor = float(parameters["robot"]["odom_factor"])
    if not .1 <= odom_factor <= 10:
        raise ValueError("Invalid odometry config")
    Path("/tmp/brain.yaml").write_text(yaml.safe_dump(brain))
    v = yaml.safe_load(Path("src/vision/config/vision.yaml").read_text())
    v["camera"]["color_topic"] = "/sim/rgb/compressed"
    v["camera"]["intrin"].update(fx=FX, fy=FX, cx=272., cy=224.)
    v["camera"]["extrin"] = [[0., 0., 1., 0.060138], [-1., 0., 0., 0.0351],
                            [0., -1., 0., 0.012774], [0., 0., 0., 1.]]
    v["ball_pose_estimator"]["radius"] = .0785
    v["use_depth"] = False
    Path("/tmp/vision.yaml").write_text(yaml.safe_dump(v))
    return odom_factor


def referee(phase, elapsed, seq):
    sec = max(0, 600 - int(elapsed))
    h = struct.pack("<4s10Bhh", b"RGme", 20, seq % 256, 3, 0,
                    0, 0, phase, 0, 1, 66, sec, 0)
    return h + b"".join(struct.pack("<6BHH", number, color, 2, 1, 0, 0, 0, 1000)
                        + bytes(3 * 20) for color, number in enumerate((66, 67)))


def execute(team, player):
    odom_factor = config(team, player)
    rclpy.init()
    node = rclpy.create_node("sim_sensors", parameter_overrides=[Parameter("use_sim_time", value=True)])
    clock = node.create_publisher(Clock, "/clock", 10)
    fall = node.create_publisher(RawBytesMsg, "/fall_down_recovery_state", 10)
    head = node.create_publisher(Pose, "/head_pose", 10)
    info = node.create_publisher(CameraInfo, "/boostercamera/head/rgb/camera_info", 1)
    geometry = node.create_publisher(CameraInfo, "/boostercamera/head/depth/camera_info", 1)
    image = node.create_publisher(CompressedImage, "/sim/rgb/compressed", 1)
    low = node.create_publisher(LowState, "/low_state", 1)
    odom = node.create_publisher(Odometer, "/odometer_state", 1)
    inbox = deque(maxlen=4)
    latest = {"stop": False, "ns": 0, "phase": 0}
    seen = set()

    def feed(s, recovery):
        ns = s["ns"]
        stamp = Clock()
        stamp.clock.sec, stamp.clock.nanosec = divmod(ns, 10**9)
        clock.publish(stamp)
        fall.publish(RawBytesMsg(msg=recovery))
        pose = Pose()
        # JSON numbers like 0.0 arrive from JavaScript as int, but generated
        # ROS message setters require float for these fields.
        pose.position.x, pose.position.y, pose.position.z = map(float, s["head_pos"])
        q = pose.orientation
        q.w, q.x, q.y, q.z = map(float, s["head_quat"])
        head.publish(pose)
        state = LowState()
        state.imu_state.rpy, state.imu_state.gyro, state.imu_state.acc = (
            list(map(float, s[key])) for key in ("rpy", "gyro", "acc")
        )
        state.motor_state_serial = [
            MotorState(q=float(pos), dq=float(vel))
            for pos, vel in zip(s["q"], s["dq"])
        ]
        low.publish(state)
        x, y, theta = map(float, s["odom"])
        odom.publish(Odometer(x=x, y=y, theta=theta))
        if "jpeg" in s:
            msg = CompressedImage(format="jpeg", data=base64.b64decode(s["jpeg"], validate=True))
            msg.header.frame_id = "head_booster_stereo_rgb_link"
            msg.header.stamp = stamp.clock
            intrinsics = CameraInfo(width=544, height=448, header=msg.header)
            intrinsics.k = [FX, 0., 272., 0., FX, 224., 0., 0., 1.]
            info.publish(intrinsics)
            geometry.publish(intrinsics)  # optical geometry only; never fake a depth image
            image.publish(msg)

    def receive():
        try:
            for line in sys.stdin:
                inbox.append(json.loads(line))
        finally:
            latest["stop"] = True

    def request(msg):
        if not latest["ns"]:
            return
        try:
            api = json.loads(msg.header)["api_id"]
            if api != 2004 and latest["phase"] != 3:
                return
            body = json.loads(msg.body)
            if api in seen:
                return
            if api == 2001 and type(body) is dict:
                values = [body[k] for k in ("vx", "vy", "vyaw")]
                label = "move"
            elif api == 2004 and type(body) is dict and body.keys() == {"pitch", "yaw"}:
                values = [body[k] for k in ("pitch", "yaw")]
                label = "head"
            elif api == 2008 and body is None:
                seen.add(api)
                emit(ns=latest["ns"], get_up=True)
                return
            else:
                return
            if all(type(v) in (float, int) and math.isfinite(v) for v in values):
                seen.add(api)
                emit(ns=latest["ns"], **{label: values})
        except (AttributeError, KeyError, ValueError, TypeError, OverflowError):
            return

    node.create_subscription(RpcReqMsg, SINK, request, 10)
    readiness = {"game": None, "samples": 0, "detections": 0, "decision": ""}
    def detection(_msg):
        readiness["detections"] += 1
    node.create_subscription(GameControlData, "/robocup/game_controller", lambda msg: readiness.update(game=msg.state), 10)
    node.create_subscription(Detections, "/booster_soccer/detection", detection, 10)
    node.create_subscription(String, "/booster_soccer/player_decision", lambda msg: readiness.update(decision=msg.data[:80]), 10)

    try:
        with ExitStack() as stack:
            sock = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
            gc = stack.enter_context(process("game_controller"))
            brain = stack.enter_context(process("brain", "--ros-args",
                "--params-file", "/tmp/brain.yaml", "-p", "enable_com:=false",
                "-p", "game_control_ip:=127.0.0.1", "-p", "use_sim_time:=true",
                "-p", "RLVisionKick.enableAutoVisualKick:=false",
                "-p", "tree_file_path:=/soccer/src/brain/behavior_trees/game.xml",
                "-p", "vision_config_path:=/tmp/vision.yaml",
                "-r", "/LocoApiTopicReq:=" + SINK, "--log-level", "warn"))
            vision = stack.enter_context(process("vision", "/tmp/vision.yaml", "", "--ros-args",
                "-p", "use_sim_time:=true", "-p", "save_data:=true", "-p", "save_depth:=false",
                "-p", "detection_model_path:=/soccer/src/vision/model/det.onnx",
                "-p", "segmentation_model_path:=/soccer/src/vision/model/seg.onnx"))
            deadline = time.monotonic() + 55
            seq = 0
            while not (image.get_subscription_count() and head.get_subscription_count() and readiness["game"] is not None):
                if time.monotonic() > deadline or any(p.poll() is not None for p in (brain, gc, vision)):
                    raise RuntimeError("ROS nodes did not confirm readiness")
                sock.sendto(referee(0, 0, seq), ("127.0.0.1", 3838))
                seq += 1
                rclpy.spin_once(node, timeout_sec=.1)
            emit(ready=True, odomFactor=odom_factor)
            Thread(target=receive, daemon=True).start()
            while not latest["stop"] or inbox:
                if any(p.poll() is not None for p in (brain, gc, vision)):
                    raise RuntimeError("A ROS node exited")
                if inbox:
                    frame = inbox.popleft()
                    sample = frame["sample"]
                    if sample["ns"] <= latest["ns"]:
                        continue
                    latest.update(ns=sample["ns"], phase=frame["phase"])
                    seen.clear()
                    feed(sample, frame["recovery"])
                    readiness["samples"] += 1
                    if readiness["samples"] % 30 == 0:
                        emit(diagnostic=readiness)
                    if seq % 3 == 0:
                        sock.sendto(referee(frame["phase"], frame["matchTime"], seq),
                                    ("127.0.0.1", 3838))
                    seq += 1
                rclpy.spin_once(node, timeout_sec=.001)
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == "__main__":
    up = {name for _, name in socket.if_nameindex()
          if int(Path(f"/sys/class/net/{name}/flags").read_text(), 16) & 1}
    if up != {"lo"} or Path("/proc/net/route").read_text().splitlines()[1:]:
        raise SystemExit("Isolated network required")
    team, player = map(int, sys.argv[1:])
    if team not in (66, 67) or player not in (1, 2, 3):
        raise SystemExit("Invalid demo roster")
    execute(team, player)

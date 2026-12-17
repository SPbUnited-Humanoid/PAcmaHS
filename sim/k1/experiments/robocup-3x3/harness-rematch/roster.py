from contextlib import ExitStack
from collections import deque
from pathlib import Path
from threading import Thread
import json
import math
import os
import socket
import struct
import sys
import time

import rclpy
from rclpy.parameter import Parameter
from rosgraph_msgs.msg import Clock
from booster_msgs.msg import RpcReqMsg
from booster_interface.msg import RawBytesMsg
from geometry_msgs.msg import Pose2D
import yaml
from scenario import ROOT, SINK, Scenario, process
from camera import CameraFeed

def emit(**data):
    print("DEMO " + json.dumps(data), flush=True)

if {name for _, name in socket.if_nameindex() if int(Path(f"/sys/class/net/{name}/flags").read_text(), 16) & 1} != {"lo"}:
    raise SystemExit("Isolated network required")
if Path("/proc/net/route").read_text().splitlines()[1:]:
    raise SystemExit("Route found")

team, player = map(int, sys.argv[1:3])
if team not in (66, 67) or player not in (1, 2, 3):
    raise SystemExit("Invalid demo roster")
rclpy.init()
node = rclpy.create_node("sim_sensors", parameter_overrides=[Parameter("use_sim_time", value=True)])
clock_pub = node.create_publisher(Clock, "/clock", 10)
fall_pub = node.create_publisher(RawBytesMsg,"/fall_down_recovery_state",10)
feed = CameraFeed(node)
field_pose = None
def pose(msg):
    global field_pose
    field_pose = [msg.x,msg.y,msg.theta]
node.create_subscription(Pose2D,"/booster_soccer/robot_pose",pose,10)
vconfig = feed.configure("src/vision/config/vision.yaml")
latest = dict(ns=0, stop=False, sent=0)
inbox = deque(maxlen=32)
stats = dict(cameras=0, samples=0, decisions=0, valid_moves=0, nonzero=0)
cfg = yaml.safe_load(Path("src/brain/config/config.yaml").read_text())
k1 = yaml.safe_load(Path("/h/k1-real-brain.yaml").read_text())
base = next(iter(cfg.values()))["ros__parameters"]
original = next(iter(k1.values()))["ros__parameters"]
# Use the original robot tuning in the selected code version. Team-specific
# and simulator transport overrides are deliberately separate.
base["robot"].update(original["robot"])
if abs(base["robot"]["odom_factor"] - .8)>1e-8:
    raise RuntimeError("Review initial pose scaling for this K1 config")
base["game"].update(original["game"])
base["game"].update(team_id=team, player_id=player,
                    player_role="goal_keeper" if player == 3 else "striker",
                    number_of_players=3)
Path("/tmp/brain.yaml").write_text(yaml.safe_dump(cfg))

def receive():
    for line in sys.stdin:
        inbox.append(json.loads(line))
    latest["stop"] = True

def move(msg):
    if not latest["ns"] or latest["phase"] != 3:
        return
    try:
        api=json.loads(msg.header)["api_id"]
        # Sandbox-local response from the real brain. The parent only accepts
        # this as a request to upright the same simulated body's current slot.
        if api == 2008 and json.loads(msg.body) is None:
            emit(get_up=True,ns=latest["ns"])
            return
        if api != 2001 or latest["sent"] == latest["ns"]: return
        body = json.loads(msg.body)
        axes = [body[k] for k in ("vx", "vy", "vyaw")]
        if not all(type(v) in (float, int) and math.isfinite(v) for v in axes): return
        stats["valid_moves"] += 1
        stats["nonzero"] += any(abs(v) > 1e-5 for v in axes)
        latest["sent"] = latest["ns"]
        emit(move=axes, ns=latest["ns"])
    except (AttributeError, KeyError, ValueError, TypeError):
        return

def referee(ns, phase, seq):
    sec = max(0, 120 - ns // 10**9)
    header = struct.pack("<4s10Bhh", b"RGme", 20, seq % 256, 3, 0,
        0, 0, phase, 0, 1, 66, sec, 0)
    teams = b"".join(struct.pack("<6BHH", number, color, 2, 1, 0, 0, 0, 1000)
                     + bytes(3 * 20) for color, number in enumerate((66, 67)))
    return header + teams

def main():
    with ExitStack() as stack:
        sock = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
        receiver = stack.enter_context(process("game_controller"))
        brain = stack.enter_context(process("brain", "--ros-args",
            "--params-file", "/tmp/brain.yaml", "-p", "enable_com:=false",
            "-p", "game_control_ip:=127.0.0.1", "-p", "use_sim_time:=true",
            "-p", "RLVisionKick.enableAutoVisualKick:=false",
            "-p", "tree_file_path:=/soccer/src/brain/behavior_trees/game.xml",
            "-p", "vision_config_path:=" + str(ROOT / vconfig),
            "-r", "/LocoApiTopicReq:=" + SINK, "--log-level", "warn"))
        vision = stack.enter_context(process("vision", vconfig, "", "--ros-args",
            "-p", "use_sim_time:=true", "-p", "save_data:=true", "-p", "save_depth:=false",
            "-p", "detection_model_path:=/soccer/src/vision/model/det.onnx",
            "-p", "segmentation_model_path:=/soccer/src/vision/model/seg.onnx"))
        scenario = Scenario(node, sock, [receiver, brain])
        node.create_subscription(RpcReqMsg, SINK, move, 10)
        time_limit = time.monotonic() + 55
        while not feed.image.get_subscription_count() or not feed.head.get_subscription_count():
            if time.monotonic() > time_limit or any(p.poll() is not None for p in (brain, receiver, vision)):
                raise RuntimeError("ROS processes not ready")
            rclpy.spin_once(node, timeout_sec=0.1)
        emit(ready=True, team=team, player=player)
        Thread(target=receive, daemon=True).start()
        seq, next_diag = 0, 0
        while not latest["stop"] or inbox:
            if any(p.poll() is not None for p in (brain, receiver, vision)):
                raise RuntimeError("A ROS process exited")
            if inbox:
                frame = inbox.popleft()
                sample = frame["sample"]
                ns = sample["ns"]
                if ns <= latest["ns"]: continue
                phase = frame["phase"]
                latest.update(ns=ns, phase=phase)
                msg = Clock()
                msg.clock.sec, msg.clock.nanosec = divmod(ns, 10**9)
                clock_pub.publish(msg)
                fall_pub.publish(RawBytesMsg(msg=frame["recovery"]))
                feed.publish(sample)
                stats["samples"] += 1
                stats["cameras"] += "jpeg" in sample
                if seq % 3 == 0:
                    sock.sendto(referee(ns, phase, seq), ("127.0.0.1", 3838))
                seq += 1
                if ns >= next_diag:
                    next_diag = ns + 10**9
                    stats["decisions"] = len(scenario.decisions)
                    emit(ns=ns, stats=stats, detections=len(feed.received),
                         strong_balls=sum(any(x.label == "Ball" and x.confidence >= 50 for x in d.detected_objects) for d in feed.received),
                         decision=scenario.decisions[-1:] or None, game=scenario.states[-1:] or None,
                         brain_pose=field_pose)
            rclpy.spin_once(node, timeout_sec=.001)
        emit(done=True, ns=latest["ns"], stats=stats, states=scenario.states[-2:], detections=len(feed.received))
    node.destroy_node()
    rclpy.shutdown()

main()

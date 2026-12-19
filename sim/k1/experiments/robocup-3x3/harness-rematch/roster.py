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
from head_protocol import decode_head

def emit(**data):
    print("DEMO " + json.dumps(data), flush=True)

team, player = map(int, sys.argv[1:3])
if team not in (66, 67) or player not in (1, 2, 3):
    raise SystemExit("Invalid demo roster")
team_udp = os.getenv("PACMAHS_SIM_TEAM_UDP") == "1"
if team_udp:
    # Each player has its own ROS graph; only team UDP crosses containers.
    os.environ["ROS_LOCALHOST_ONLY"] = "1"
    os.environ["ROS_DOMAIN_ID"] = str(10 + (team - 66) * 3 + player)
from team_network import brain_environment
brain_env = brain_environment("blue" if team == 66 else "red")
rclpy.init()
node = rclpy.create_node("sim_sensors", parameter_overrides=[Parameter("use_sim_time", value=True)])
clock_pub = node.create_publisher(Clock, "/clock", 10)
fall_pub = node.create_publisher(RawBytesMsg,"/fall_down_recovery_state",10)
feed = CameraFeed(node)
head_probe = os.getenv("PACMAHS_HEAD_PROBE") == "1"
if head_probe:
    from vision_interface.msg import Detections

    def diagnostic_detection(msg):
        stamp = msg.header.stamp
        parts = [
            [d.confidence, (d.xmin + d.xmax) / 2, (d.ymin + d.ymax) / 2]
            for d in msg.detected_objects
            if d.label == "Ball"
        ]
        emit(vision=max(parts, default=None), ns=stamp.sec * 10**9 + stamp.nanosec)

    node.create_subscription(Detections, "/booster_soccer/detection", diagnostic_detection, 10)
field_pose = None
def pose(msg):
    global field_pose
    field_pose = [msg.x,msg.y,msg.theta]
node.create_subscription(Pose2D,"/booster_soccer/robot_pose",pose,10)
vconfig = feed.configure("src/vision/config/vision.yaml")
latest = dict(ns=0, stop=False, sent=0, head_sent=0)
inbox = deque(maxlen=32)
stats = dict(cameras=0, samples=0, decisions=0, valid_moves=0, nonzero=0, head_requests=0)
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
    if not latest["ns"] or (latest["phase"] != 3 and not head_probe):
        return
    try:
        header=json.loads(msg.header)
        api=header["api_id"]
        requested_head = decode_head(header, msg.body)
        if requested_head is not None:
            if latest["head_sent"] != latest["ns"]:
                latest["head_sent"] = latest["ns"]
                stats["head_requests"] += 1
                emit(head=requested_head, ns=latest["ns"])
            return
        if latest["phase"] != 3:
            return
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
    except (AttributeError, KeyError, ValueError, TypeError, OverflowError):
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
        team_inbox = None
        peer_packets = {}
        if team_udp:
            team_inbox = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
            team_inbox.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            team_inbox.bind(("0.0.0.0", 10000 + team))
            team_inbox.setblocking(False)
        receiver = stack.enter_context(process("game_controller"))
        brain = stack.enter_context(process("brain", "--ros-args",
            "--params-file", "/tmp/brain.yaml", "-p", f"enable_com:={str(team_udp).lower()}",
            "-p", "game_control_ip:=127.0.0.1", "-p", "use_sim_time:=true",
            "-p", "RLVisionKick.enableAutoVisualKick:=false",
            "-p", "tree_file_path:=/soccer/src/brain/behavior_trees/game.xml",
            "-p", "vision_config_path:=" + str(ROOT / vconfig),
            # CamTrack's angular conversion reads CameraInfo on this channel.
            # Use calibrated RGB intrinsics; do not simulate a fake depth image.
            "-p", "vision.depth_camera_info_topic:=/boostercamera/head/rgb/camera_info",
            "-r", "/LocoApiTopicReq:=" + SINK, "--log-level", "warn", env=brain_env))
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
        emit(ready=True, team=team, player=player, team_udp=team_udp)
        Thread(target=receive, daemon=True).start()
        seq, next_diag = 0, 0
        while not latest["stop"] or inbox:
            if any(p.poll() is not None for p in (brain, receiver, vision)):
                raise RuntimeError("A ROS process exited")
            if team_inbox is not None:
                for _ in range(32):
                    try:
                        packet, _sender = team_inbox.recvfrom(513)
                    except BlockingIOError:
                        break
                    if 24 <= len(packet) <= 512:
                        magic, _, from_team, from_player = struct.unpack_from("<4i", packet)
                        if magic == 31202 and from_team == team and from_player in (1, 2, 3) and from_player != player:
                            peer_packets[from_player] = peer_packets.get(from_player, 0) + 1
            if inbox:
                frame = inbox.popleft()
                sample = frame["sample"]
                ns = sample["ns"]
                if ns <= latest["ns"]: continue
                phase = frame["phase"]
                latest.update(ns=ns, phase=phase)
                msg = Clock()
                msg.clock.sec, msg.clock.nanosec = divmod(ns, 10**9)
                if team_udp:
                    clock_path = Path("/tmp/pacmahs-team-clock")
                    new_clock = clock_path.with_suffix(".next")
                    new_clock.write_bytes(struct.pack("=Q", ns))
                    new_clock.replace(clock_path)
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
                         brain_pose=field_pose, team_peer_packets=peer_packets)
            rclpy.spin_once(node, timeout_sec=.001)
        emit(done=True, ns=latest["ns"], stats=stats, states=scenario.states[-2:], detections=len(feed.received), team_peer_packets=peer_packets)
    node.destroy_node()
    rclpy.shutdown()

main()

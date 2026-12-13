"""Run unmodified RoboCup Demo nodes in an isolated ROS graph."""
from contextlib import contextmanager, ExitStack
import json
from pathlib import Path
import socket
import struct
import subprocess
import time
import sys

import rclpy
from booster_msgs.msg import RpcReqMsg
from game_controller_interface.msg import GameControlData
from std_msgs.msg import String
from vision_interface.msg import DetectedObject, Detections

ROOT = Path("/soccer")
TEAM = 66
PLAY, END = 3, 4
SINK = "/sim/requests"


@contextmanager
def process(package, *args):
    binary = ROOT / f"install/{package}/lib/{package}/{package}_node"
    with open(f"/tmp/{package}.log", "w+") as log:
        proc = subprocess.Popen([binary, *args], stdout=log, stderr=subprocess.STDOUT)
        try:
            yield proc
        except Exception:
            log.seek(0)
            print(log.read()[-1600:])
            raise
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def packet(number, state, free_kick_stop=False):
    # RoboCupGameControlDataV20 from the very same game_controller checkout.
    stopped = int(free_kick_stop)
    set_play = 1 if free_kick_stop else 0  # SET_PLAY_DIRECT_FREE_KICK
    header = struct.pack("<4s10Bhh", b"RGme", 20, number % 256, 5, 0, stopped, 0,
                         state, set_play, 1, TEAM, 300, 0)
    teams = b"".join(struct.pack("<6BHH", team, color, 2, 1, 0, 0, 0, 1000)
                     + bytes(3 * 20) for color, team in enumerate([TEAM, TEAM + 1]))
    assert len(header + teams) == 158, f"GameController: expected 158 bytes; got {len(header + teams)}"
    return header + teams


class Scenario:
    def __init__(self, node, gc, processes):
        self.node = node
        self.gc = gc
        self.processes = processes
        self.number = 0
        self.states, self.decisions, self.velocities = [], [], []
        node.create_subscription(GameControlData, "/robocup/game_controller",
                                 lambda m: self.states.append((m.state, m.stopped, m.set_play)), 10)
        node.create_subscription(String, "/booster_soccer/player_decision",
                                 lambda m: self.decisions.append(m.data), 10)
        node.create_subscription(RpcReqMsg, SINK, self.output, 10)
        self.detections = None

    def output(self, message):
        if json.loads(message.header)["api_id"] == 2001:  # Booster Move
            body = json.loads(message.body)
            self.velocities.append((body["vx"], body["vy"], body["vyaw"]))

    def referee(self, state, stop=False):
        self.gc.sendto(packet(self.number, state, stop), ("127.0.0.1", 3838))
        self.number += 1

    def reset_observations(self):
        self.states.clear()
        self.decisions.clear()
        self.velocities.clear()

    def check_stop(self):
        if len(self.velocities) < 5 or any(v != (0, 0, 0) for v in self.velocities[-5:]):
            raise AssertionError(f"brain GC={self.states[-1:]}: expected 5 zero Moves; got {self.velocities[-5:]}")

    def observe(self, state, visible, duration, stop=False):
        self.reset_observations()
        until = time.monotonic() + duration
        while time.monotonic() < until:
            for proc in self.processes:
                if proc.poll() is not None:
                    raise RuntimeError(f"{proc.args[0]} exited ({proc.returncode})")
            self.referee(state, stop)
            # Vision always supplies four projected image corners, even on a miss.
            msg = Detections(corner_pos=[8., 6., 8., -6., 0.4, -0.5, 0.4, 0.5, 6., 0.])
            msg.header.stamp = self.node.get_clock().now().to_msg()
            if visible:
                # A fixture at the detection boundary, independent of any scene coordinates.
                msg.detected_objects = [DetectedObject(label="Ball", confidence=95.,
                    position_projection=[2.5, 0.1, 0.], xmin=250, ymin=270, xmax=272, ymax=292)]
            self.detections.publish(msg)
            next_tick = time.monotonic() + 0.05
            while time.monotonic() < next_tick:
                rclpy.spin_once(self.node, timeout_sec=0.005)
        print(f"GC={self.states[-1:]} ball={visible} decisions={sorted(set(self.decisions))} "
              f"moves={len(self.velocities)} last={self.velocities[-1:]}", flush=True)
        expected = (state, int(stop), int(stop))
        if self.states[-1:] != [expected]:
            raise AssertionError(f"GameController: expected {expected}; received {self.states[-3:]}")

    def run(self):
        self.detections = self.node.create_publisher(Detections, "/booster_soccer/detection", 1)
        for phase, visible, duration in (("approach", True, 3), ("hidden", False, 3), ("return", True, 1)):
            self.observe(PLAY, visible, duration)
            expected = "striker-chase" if visible else "striker-find"
            if self.decisions[-1:] != [expected]:
                raise AssertionError(f"brain {phase}: expected {expected}; got {self.decisions[-3:]}")
            if visible and not any(vx > 0 for vx, _, _ in self.velocities):
                raise AssertionError(f"brain {phase}: expected forward Move; got {self.velocities[-3:]}")
        self.observe(PLAY, True, 1, stop=True)
        self.check_stop()
        self.observe(END, True, 1)
        self.check_stop()


if __name__ == "__main__":
    # Docker Desktop may expose dormant tunnel devices. Only loopback may be up.
    up = {name for _, name in socket.if_nameindex()
          if int(Path(f"/sys/class/net/{name}/flags").read_text(), 16) & 1}
    if up != {"lo"} or Path("/proc/net/route").read_text().splitlines()[1:]:
        raise SystemExit("Run only inside Docker with --network none")
    rclpy.init()
    with ExitStack() as stack:
        node = rclpy.create_node("sim_test")
        gc = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
        mode = sys.argv[1:]
        if mode not in ([], ["--vision"], ["--loop"]):
            raise SystemExit("expected --vision or --loop")
        camera_test = bool(mode)
        live = mode == ["--loop"]
        config = "src/vision/config/vision.yaml"
        if camera_test:
            from camera import CameraTest
            if live:
                from live import LiveTest
                camera = LiveTest(node, sys.stdin)
            else:
                camera = CameraTest(node, sys.stdin)
            config = camera.configure(config)
        receiver = stack.enter_context(process("game_controller"))
        brain = stack.enter_context(process("brain", "--ros-args",
            "--params-file", "src/brain/config/config.yaml",
            "-p", "enable_com:=false", "-p", "game_control_ip:=127.0.0.1",
            "-p", "RLVisionKick.enableAutoVisualKick:=false",
            "-p", "tree_file_path:=/soccer/src/brain/behavior_trees/game.xml",
            "-p", "vision_config_path:=" + str(ROOT / config),
            "-r", "/LocoApiTopicReq:=" + SINK, "--log-level", "warn"))
        scenario = Scenario(node, gc, [receiver, brain])
        if camera_test:
            # This revision calls LogYAML unconditionally. Keep the logger in tmpfs.
            vision = stack.enter_context(process("vision", config, "", "--ros-args",
                "-p", "save_data:=true", "-p", "save_depth:=false",
                "-p", "detection_model_path:=/soccer/src/vision/model/det.onnx",
                "-p", "segmentation_model_path:=/soccer/src/vision/model/seg.onnx"))
            camera.run(scenario, vision, PLAY, END)
        else:
            scenario.run()
        node.destroy_node()
    rclpy.shutdown()

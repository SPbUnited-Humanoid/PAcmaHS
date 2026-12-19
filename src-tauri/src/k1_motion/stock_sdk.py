#!/usr/bin/env python3
"""Invocations of the factory Booster SDK for one SSH session."""

from __future__ import annotations

import errno
import json
import math
import os
import select
import signal
import socket
import sys
import time
from dataclasses import dataclass

SDK_SITE = "/opt/booster/python3/site-packages"
PROTOCOL = 1
MAX_FRAME = 2048
STATUS_AGE = 0.5
INPUT_AGE = 0.25
IDLE_TIMEOUT = 3.0
MODES = {0: "DAMP", 1: "PREP", 2: "WALK", 3: "CUSTOM", 4: "SOCCER"}
TRANSITIONS = {"DAMP": ("PREP",), "PREP": ("DAMP", "WALK"), "WALK": ("PREP",)}
BODY_CONTROLS = {"DAMP": (1,), "PREP": (2,), "WALK": (3, 5, 12)}


class Refusal(Exception):
    pass


@dataclass(frozen=True)
class Observation:
    mode: str | None = None
    body: int = 0
    busy: bool = True
    upright: bool = False
    fallen: bool = False
    ready: bool = False


class Booster:
    def __init__(self):
        sys.path.insert(0, SDK_SITE)
        try:
            import booster_robotics_sdk_python as sdk
        except ModuleNotFoundError as error:
            if error.name == "booster_robotics_sdk_python":
                raise Refusal("sdk_not_installed") from error
            raise

        self.sdk = sdk
        self.body = self.pose = self.fall = None
        self.remote_conflict = False
        # Let the installed BoosterOS DDS profile select its own interface.
        sdk.ChannelFactory.Instance().Init(0, "")
        self.client = sdk.B1LocoClient()
        self.client.Init()
        if not self.client.WaitForService(5000, True):
            raise Refusal("sdk_unavailable")
        info = self.client.GetRobotInfo()
        self.serial, self.firmware = info.serial_number, info.version
        self.subscribers = [
            sdk.B1RobotStatesSubscriber(self.on_body, sdk.kTopicRobotStates),
            sdk.B1LowStateSubscriber(self.on_pose),
            sdk.B1FallDownStateSubscriber(self.on_fall),
            sdk.B1RemoteControllerStateSubscriber(self.on_remote, sdk.kTopicRemoteControllerState),
        ]
        for subscriber in self.subscribers:
            subscriber.InitChannel()

    def on_body(self, msg):
        self.body = (time.monotonic(), MODES.get(int(msg.current_mode)),
                     int(msg.current_body_control), bool(msg.current_actions))

    def on_pose(self, msg):
        rpy = tuple(msg.imu_state.rpy)
        if len(msg.motor_state_parallel) == 22 and len(rpy) == 3 and all(map(math.isfinite, rpy)):
            self.pose = (time.monotonic(), rpy[0], rpy[1])
        else:
            self.pose = None

    def on_fall(self, msg):
        self.fall = (time.monotonic(), int(msg.fall_down_state), bool(msg.is_recovery_available))

    def on_remote(self, msg):
        if (any(abs(getattr(msg, axis)) > 0.12 for axis in ("lx", "ly", "rx", "ry"))
                or int(msg.event) in (0x602, 0x603)):
            self.remote_conflict = True

    def observe(self, now):
        body, pose, fall = self.body, self.pose, self.fall
        if body is None or now - body[0] >= STATUS_AGE:
            return Observation()
        if pose is None or fall is None or now - min(pose[0], fall[0]) >= STATUS_AGE:
            return Observation(mode=body[1], body=body[2])
        return Observation(
            mode=body[1],
            body=body[2],
            busy=body[3],
            upright=max(abs(pose[1]), abs(pose[2])) < 0.30,
            fallen=fall[1] == 2 and fall[2],
            ready=fall[1] == 0,
        )

    def mode(self, mode):
        names = {"DAMP": "kDamping", "PREP": "kPrepare", "WALK": "kWalking"}
        self.client.ChangeMode(getattr(self.sdk.RobotMode, names[mode]))

    def action(self, action):
        if action == "stand":
            self.client.GetUp(self.sdk.GetUpVersion.kV1)
        elif action == "wave":
            self.client.WaveHand(self.sdk.HandAction.kHandOpen)
        elif action == "dance":
            self.client.Dance(self.sdk.DanceId.kNewYear)
        else:
            raise Refusal("command_blocked")

    def move(self, vx, vy, vyaw):
        self.client.MoveCommand(vx, vy, vyaw)

    def head(self, pitch, yaw):
        target = self.sdk.RotateHeadParameter(pitch, yaw)
        self.client.SendApiRequestFireAndForget(
            self.sdk.LocoApiId.kRotateHead, target.to_json_str()
        )

    def center_head(self):
        target = self.sdk.RotateHeadWithTimeParameter(0.0, 0.0, 300)
        self.client.SendApiRequestFireAndForget(
            self.sdk.LocoApiId.kRotateHeadWithTime, target.to_json_str()
        )


def normalized(axes, names):
    if not isinstance(axes, dict) or axes.keys() != set(names):
        raise Refusal("invalid_axes")
    result = tuple(axes[name] for name in names)
    if not all(type(value) in (float, int) and -1 <= value <= 1 for value in result):
        raise Refusal("invalid_axes")
    return result


class Control:
    def __init__(self, sdk, expected_serial, now=time.monotonic):
        self.sdk = sdk
        self.now = now
        self.serial, self.firmware = sdk.serial, sdk.firmware
        self.authorized = expected_serial == self.serial
        self.moving = False
        self.head_mode = None
        self.last_input = None
        self.last_write = -math.inf
        self.after_action = -math.inf

    def status(self):
        obs = self.sdk.observe(self.now())
        status = dict(mode=obs.mode, modes=[], actions=[], walk=False, head=False)
        if not self.authorized or self.sdk.remote_conflict or obs.busy or self.now() < self.after_action:
            return status
        # PREP and WALK must report their normal torso controller. The bit for
        # get-up is the firmware's recovery permission, not an IMU guess.
        normal_controller = obs.body in BODY_CONTROLS.get(obs.mode, ())
        stable = obs.ready and obs.upright and normal_controller
        if obs.mode in ("DAMP", "PREP") and obs.fallen and normal_controller:
            status["actions"].append("stand")
        if stable:
            status["modes"] = list(TRANSITIONS[obs.mode])
            if obs.mode in ("PREP", "WALK"):
                status["head"] = True
            if obs.mode == "WALK":
                status["actions"].extend(("wave", "dance"))
                status["walk"] = True
        return status

    def stop(self, center_head=False):
        self.last_input = None
        if self.moving:
            # A local Move(0) cancels our stream only while we still own it.
            if not self.sdk.remote_conflict:
                self.sdk.move(0.0, 0.0, 0.0)
            self.moving = False
        if center_head:
            self.center_head(self.status())
        self.head_mode = None

    def center_head(self, status):
        if self.head_mode is not None and status["head"] and self.head_mode == status["mode"]:
            self.sdk.center_head()
        self.head_mode = None

    def tick(self):
        if self.sdk.remote_conflict:
            raise Refusal("authority_lost")
        if self.last_input is None:
            return
        status = self.status()
        if self.now() - self.last_input >= INPUT_AGE or (self.moving and not status["walk"]):
            self.stop()
            raise Refusal("input_expired")

    def execute(self, command, issued_at):
        kind = command.get("type")
        if kind == "status":
            return
        if kind == "stop":
            self.stop(command.get("centerHead") is True and self.now() - issued_at < INPUT_AGE)
            return
        self.tick()
        now = self.now()
        if now - issued_at >= INPUT_AGE:
            raise Refusal("input_expired")
        status = self.status()
        if not self.authorized or status["mode"] is None or command.get("expectedMode") != status["mode"]:
            raise Refusal("mode_changed")
        if kind == "mode" and command.get("mode") in status["modes"] and not self.moving:
            self.sdk.mode(command["mode"])
            self.after_action = self.now() + 0.3
        elif kind == "action" and command.get("action") in status["actions"] and not self.moving:
            self.sdk.action(command["action"])
            self.after_action = self.now() + 0.3
        elif kind == "axes":
            walk, head = command.get("walk"), command.get("head")
            if ((walk is None and head is None) or (walk is not None and not status["walk"])
                    or (head is not None and not status["head"])):
                raise Refusal("input_blocked")
            vx, vy, yaw = normalized(walk, ("y", "x", "turn")) if walk is not None else (0, 0, 0)
            pitch, neck = normalized(head, ("y", "x")) if head is not None else (0, 0)
            if now - self.last_write < 0.045:
                return
            self.last_write = self.last_input = now
            if vx or vy or yaw:
                # Record ownership before the SDK call in case transport fails after submission.
                self.moving = True
                self.sdk.move(vx * 0.25, -vy * 0.15, -yaw * 0.35)
            elif self.moving:
                self.sdk.move(0.0, 0.0, 0.0)
                self.moving = False
            if head is not None:
                self.sdk.head(-pitch * 0.25, -neck * 0.5)
                self.head_mode = status["mode"]
            else:
                self.center_head(status)
        else:
            raise Refusal("command_blocked")


def read_frame(fd, deadline, tick):
    data = bytearray()
    while time.monotonic() < deadline:
        tick()
        ready, _, _ = select.select([fd], [], [], min(0.025, max(0, deadline - time.monotonic())))
        if not ready:
            continue
        chunk = os.read(fd, MAX_FRAME + 1 - len(data))
        if not chunk:
            return None
        data.extend(chunk)
        if len(data) > MAX_FRAME or (b"\n" in data and not data.endswith(b"\n")):
            raise Refusal("invalid_frame")
        if data.endswith(b"\n"):
            frame = json.loads(data)
            if not isinstance(frame, dict):
                raise Refusal("invalid_frame")
            return frame
    return None


def serve(fd, send, open_robot):
    control = None
    sequence = 0
    try:
        hello = read_frame(fd, time.monotonic() + IDLE_TIMEOUT, lambda: None)
        if hello is None:
            return
        if hello.get("type") != "hello" or hello.get("version") != PROTOCOL:
            raise Refusal("protocol_mismatch")
        control = open_robot(hello.get("serial"))
        if not control.authorized:
            raise Refusal("identity_mismatch")
        send(dict(protocol=PROTOCOL, sequence=sequence, serial=control.serial,
                  firmware=control.firmware, status=control.status()))
        while True:
            issued = time.monotonic()
            sequence += 1
            frame = read_frame(fd, issued + IDLE_TIMEOUT, control.tick)
            if frame is None:
                return
            if frame.get("sequence") != sequence - 1:
                raise Refusal("session_invalid")
            try:
                control.execute(frame, issued)
            except Refusal as error:
                control.stop()
                if str(error) in ("input_expired", "authority_lost"):
                    raise
                send(dict(sequence=sequence, accepted=False, refusal=str(error), status=control.status()))
            else:
                send(dict(sequence=sequence, accepted=True, status=control.status()))
    except Refusal as error:
        send(dict(sequence=sequence, error=str(error)))
    except (ImportError, RuntimeError, ValueError, OSError, AttributeError, TypeError) as error:
        print(f"K1 motion: {error}", file=sys.stderr)
        send(dict(sequence=sequence, error="sdk_unavailable"))
    finally:
        if control is not None:
            control.stop()


def main():
    # Keep any SDK stdout on stderr. A full outbound pipe must not hold motion.
    output = os.dup(sys.stdout.fileno())
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    os.set_blocking(output, False)

    def send(frame):
        data = (json.dumps(frame, separators=(",", ":"), allow_nan=False) + "\n").encode()
        if len(data) > MAX_FRAME or os.write(output, data) != len(data):
            raise OSError("Short motion response")

    def handle_signal(_signum, _frame):
        raise SystemExit(0)

    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, handle_signal)

    # Linux abstract addresses are released with the process and have no
    # filesystem entry. Keep one PAcmaHS session per K1 across computers.
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as lock:
        try:
            lock.bind("\0pacmahs.k1.motion")
        except OSError as error:
            if error.errno != errno.EADDRINUSE:
                raise
            send({"sequence": 0, "error": "authority_busy"})
            return
        serve(sys.stdin.fileno(), send, lambda serial: Control(Booster(), serial))


if __name__ == "__main__":
    main()

import json
import os
import queue
import sys
import threading
import unittest
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import Mock, patch

from stock_sdk import Booster, Control, Observation, Refusal, serve

SERIAL = "01032026080001"
AXES = {
    "type": "axes",
    "expectedMode": "WALK",
    "walk": {"x": 1, "y": 0.5, "turn": -1},
    "head": {"x": -1, "y": 1},
}


class FakeRobot:
    serial = SERIAL
    firmware = "test"
    remote_conflict = False

    def __init__(self):
        self.observation = Observation("WALK", 3, False, True, False, True)
        self.calls = []

    def observe(self, _now):
        return self.observation

    def move(self, *args):
        self.calls.append(("move", *args))

    def head(self, *args):
        self.calls.append(("head", *args))

    def center_head(self):
        self.calls.append(("center_head",))

    def mode(self, mode):
        self.calls.append(("mode", mode))

    def action(self, action):
        self.calls.append(("action", action))


class StockSdkTest(unittest.TestCase):
    def test_startup_initializes_stock_fall_state_subscription(self):
        fall = Mock()
        sdk = SimpleNamespace(
            ChannelFactory=Mock(),
            B1LocoClient=Mock(),
            B1RobotStatesSubscriber=Mock(),
            B1LowStateSubscriber=Mock(),
            B1FallDownStateSubscriber=Mock(side_effect=lambda callback: fall),
            B1RemoteControllerStateSubscriber=Mock(),
            kTopicRobotStates="robot_states",
            kTopicFallDown="fall_down",
            kTopicRemoteControllerState="remote_controller_state",
        )
        client = sdk.B1LocoClient.return_value
        client.WaitForService.return_value = True
        client.GetRobotInfo.return_value = SimpleNamespace(serial_number=SERIAL, version="test")
        with patch.dict(sys.modules, booster_robotics_sdk_python=sdk), patch.object(
            sys, "path", sys.path.copy()
        ):
            robot = Booster()

        sdk.ChannelFactory.Instance.return_value.Init.assert_called_once_with(0, "")
        client.WaitForService.assert_called_once_with(5000, True)
        sdk.B1FallDownStateSubscriber.assert_called_once_with(robot.on_fall)
        fall.InitChannel.assert_called_once_with()


class MotionTest(unittest.TestCase):
    def setUp(self):
        self.now = 12.0
        self.robot = FakeRobot()
        self.control = Control(self.robot, SERIAL, lambda: self.now)

    def test_move_units_and_signs_and_intentional_release(self):
        self.control.execute(AXES, self.now)
        self.now += 0.05
        self.control.execute({"type": "stop", "centerHead": True}, self.now)
        self.assertEqual(self.robot.calls, [
            ("move", 0.125, -0.15, 0.35),
            ("head", -0.25, 0.5),
            ("move", 0.0, 0.0, 0.0),
            ("center_head",),
        ])

    def test_mode_ack_does_not_change_observation(self):
        self.robot.observation = replace(self.robot.observation, mode="DAMP", body=1)
        with self.assertRaisesRegex(Refusal, "command_blocked"):
            self.control.execute({"type": "mode", "mode": "WALK", "expectedMode": "DAMP"}, self.now)
        self.control.execute({"type": "mode", "mode": "PREP", "expectedMode": "DAMP"}, self.now)
        self.assertEqual(self.control.status()["mode"], "DAMP")
        self.robot.observation = replace(self.robot.observation, mode="PREP", body=2)
        self.assertEqual(self.control.status()["mode"], "PREP")
        self.assertEqual(self.robot.calls, [("mode", "PREP")])

    def test_firmware_recovery_gates_stand_and_lie_has_no_mapping(self):
        self.robot.observation = Observation("DAMP", 1, False, False, False, False)
        command = {"type": "action", "action": "stand", "expectedMode": "DAMP"}
        with self.assertRaisesRegex(Refusal, "command_blocked"):
            self.control.execute(command, self.now)
        self.robot.observation = replace(self.robot.observation, fallen=True)
        self.control.execute(command, self.now)
        self.now += 0.4
        with self.assertRaisesRegex(Refusal, "command_blocked"):
            self.control.execute({**command, "action": "lie"}, self.now)
        self.assertEqual(self.robot.calls, [("action", "stand")])

    def test_stale_input_and_non_finite_axes_do_not_write(self):
        with self.assertRaisesRegex(Refusal, "input_expired"):
            self.control.execute(AXES, self.now - 0.26)
        with self.assertRaisesRegex(Refusal, "invalid_axes"):
            self.control.execute({**AXES, "walk": {"x": float("nan"), "y": 0, "turn": 0}}, self.now)
        self.assertEqual(self.robot.calls, [])

    def test_walking_requires_matching_identity_and_current_robot_state(self):
        disabled = Control(self.robot, "01032026080002")
        with self.assertRaisesRegex(Refusal, "mode_changed"):
            disabled.execute(AXES, disabled.now())
        self.control.execute(AXES, self.now)
        self.robot.observation = Observation()
        with self.assertRaisesRegex(Refusal, "input_expired"):
            self.control.tick()
        self.assertEqual(self.robot.calls[-1], ("move", 0, 0, 0))

    def test_physical_remote_takeover_withdraws_control(self):
        self.control.execute(AXES, self.now)
        self.robot.remote_conflict = True
        with self.assertRaisesRegex(Refusal, "authority_lost"):
            self.control.tick()
        self.control.stop()
        self.assertEqual(self.robot.calls, [("move", 0.125, -0.15, 0.35), ("head", -0.25, 0.5)])

    def test_stdio_bridge_stops_on_loss_of_input_or_eof(self):
        for reason in ("silence", "eof"):
            with self.subTest(reason=reason):
                robot = FakeRobot()
                receive, transmit = os.pipe()
                replies = queue.Queue()
                worker = threading.Thread(target=serve, args=(
                    receive, replies.put, lambda serial: Control(robot, serial),
                ), daemon=True)
                worker.start()
                try:
                    hello = json.dumps({"type": "hello", "version": 1, "serial": SERIAL}).encode() + b"\n"
                    os.write(transmit, hello[:10])
                    os.write(transmit, hello[10:])
                    self.assertEqual(replies.get(timeout=2)["serial"], SERIAL)
                    request = {"sequence": 0, **AXES}
                    os.write(transmit, json.dumps(request).encode() + b"\n")
                    self.assertTrue(replies.get(timeout=2)["accepted"])
                    if reason == "eof":
                        os.close(transmit)
                        transmit = None
                    else:
                        self.assertEqual(replies.get(timeout=2)["error"], "input_expired")
                    worker.join(timeout=2)
                    self.assertFalse(worker.is_alive())
                    self.assertEqual(robot.calls[-1], ("move", 0, 0, 0))
                    self.assertEqual(sum(call[0] == "move" for call in robot.calls), 2)
                finally:
                    if transmit is not None:
                        os.close(transmit)
                    worker.join(timeout=2)
                    os.close(receive)

    def test_old_sequence_does_not_execute_again(self):
        robot = FakeRobot()
        receive, transmit = os.pipe()
        replies = []
        data = [
            {"type": "hello", "version": 1, "serial": SERIAL},
            {"type": "status", "sequence": 1},
        ]
        # Yield the next request only after the bridge replies, as SSH does.
        def send(frame):
            replies.append(frame)
            if data:
                os.write(transmit, json.dumps(data.pop(0)).encode() + b"\n")
        send({})
        try:
            serve(receive, send, lambda serial: Control(robot, serial))
        finally:
            os.close(transmit)
            os.close(receive)
        self.assertEqual(replies[-1]["error"], "session_invalid")
        self.assertEqual(replies[-1]["sequence"], 1)
        self.assertEqual(robot.calls, [])


if __name__ == "__main__":
    unittest.main()

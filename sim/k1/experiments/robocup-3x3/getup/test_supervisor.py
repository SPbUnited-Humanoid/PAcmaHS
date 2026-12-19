"""Fast lifecycle tests for opt-in articulated recovery."""
from unittest import TestCase, main

from getup.supervisor import ArticulatedRecovery


def scene(t, phase, generation=2, fallen=True, match=1):
    return {"matchTime": t, "simTime": t, "matchEpoch": match, "robots": [
        {"id": "red-1", "generation": generation, "x": 1.0, "y": 2.0,
         "position": [1.0, 2.0, .20 if fallen else .51],
         "quaternion": [.707, .707, 0., 0.] if fallen else [1., 0., 0., 0.],
         "fallen": fallen, "articulatedRecovery": phase}
    ]}


class Lifecycle(TestCase):
    def begin(self):
        ctrl = ArticulatedRecovery()
        ctrl.inspect(scene(0., "idle"))
        self.assertIsNone(ctrl.request("red-1", 2, 1))
        ctrl.inspect(scene(.7, "idle"))
        self.assertIsNone(ctrl.request("red-1", 1, 700_000_000))
        req_id, request = ctrl.request("red-1", 2, 700_000_000)
        self.assertEqual(request, dict(type="getUpRobot", id="red-1", matchEpoch=1, expectedGeneration=2))
        self.assertFalse(ctrl.permit("red-1", 2, 700_000_000))
        self.assertIsNone(ctrl.request("red-1", 2, 700_000_000))
        return ctrl, req_id

    def test_subsequent_pose_confirms_success_at_same_generation(self):
        ctrl, req_id = self.begin()
        event = ctrl.settle(dict(id=req_id, snapshot=scene(.7, "lifting")))
        self.assertEqual(event["status"], "lifting")
        self.assertEqual(ctrl.inspect(scene(5.3, "balancing", fallen=False)), [])
        self.assertFalse(ctrl.permit("red-1", 2, 5_300_000_000))
        event, = ctrl.inspect(scene(6.7, "stood", fallen=False))
        self.assertEqual(event["status"], "stood")
        self.assertEqual(event["generation"], event["new_generation"])
        self.assertFalse(ctrl.permit("red-1", 2, 7_000_000_000))
        self.assertTrue(ctrl.permit("red-1", 2, 7_100_000_000))

    def test_refused_or_replaced_player_is_not_counted(self):
        ctrl, req_id = self.begin()
        self.assertEqual(ctrl.settle(dict(id=req_id, error="refused"))["status"], "failed")
        self.assertIsNone(ctrl.request("red-1", 2, 700_000_000))
        ctrl, req_id = self.begin()
        ctrl.settle(dict(id=req_id, snapshot=scene(.7, "lifting")))
        event, = ctrl.inspect(scene(7., "stood", match=2, fallen=False))
        self.assertEqual(event["status"], "failed")

    def test_still_fallen_after_handoff_is_not_success(self):
        ctrl, req_id = self.begin()
        ctrl.settle(dict(id=req_id, snapshot=scene(.7, "lifting")))
        event, = ctrl.inspect(scene(6.7, "stood"))
        self.assertEqual(event["status"], "failed")
        self.assertFalse(ctrl.permit("red-1", 2, 7_100_000_000))


if __name__ == "__main__":
    main()

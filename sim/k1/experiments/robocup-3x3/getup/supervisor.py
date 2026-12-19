"""Pose-continuous recovery supervisor for the opt-in MuJoCo experiment."""
from recovery_brain import Recovery


class ArticulatedRecovery(Recovery):
    def __init__(self):
        super().__init__()
        self.in_motion = {}

    def request(self, id, generation, source_ns):
        request = super().request(id, generation, source_ns)
        if request is None:
            return None
        rid, payload = request
        return rid, {**payload, "type": "getUpRobot"}

    def settle(self, response):
        event = self.requests.pop(response["id"], None)
        if not event:
            return None
        id = event["robot"]
        failure = response.get("error")
        if failure is None:
            row = next((r for r in response["snapshot"]["robots"] if r["id"] == id), {})
            if row.get("articulatedRecovery") != "lifting":
                failure = "Physics did not confirm get-up start"
        if failure is not None:
            self.pending.pop(id, None)
            self.last[id] = event["requested_at"]
            return dict(event, mechanism="joint-torques", status="failed", reason=failure)
        self.in_motion[id] = event
        return dict(event, mechanism="joint-torques", status="lifting")

    def inspect(self, world):
        super().inspect(world)
        now = world["matchTime"]
        by_id = {robot["id"]: robot for robot in world["robots"]}
        events = []
        for id, event in tuple(self.in_motion.items()):
            robot = by_id.get(id, {})
            valid = event["match"] == world["matchEpoch"] and robot.get("generation") == event["generation"]
            state = robot.get("articulatedRecovery")
            if valid and state in ("lifting", "balancing") and now - event["requested_at"] < 17:
                continue
            self.in_motion.pop(id)
            self.pending.pop(id, None)
            self.last[id] = now
            _, qx, qy, _ = robot.get("quaternion", [0, 1, 0, 0])
            stood = (valid and state == "stood" and not robot.get("fallen", True) and
                     robot["position"][2] > .45 and 1 - 2 * (qx*qx + qy*qy) > .8)
            if stood:
                self.blocked.discard(id)
                self.fallen.pop(id, None)
                self.safe_after[id] = robot["generation"], int(round((world["simTime"] + self.warmup) * 1e9))
                events.append(dict(event, mechanism="joint-torques", status="stood", at=now,
                                   new_generation=robot["generation"], after=[robot["x"], robot["y"]]))
            else:
                events.append(dict(event, mechanism="joint-torques", status="failed", at=now,
                                   reason=f"Get-up did not end upright (physics state: {state})"))
        return events

    def state(self, id, generation):
        if id in self.in_motion or id in self.pending:
            return [3, 0, 10]
        return super().state(id, generation)

    def permit(self, id, generation, sample_ns):
        return id not in self.pending and super().permit(id, generation, sample_ns)

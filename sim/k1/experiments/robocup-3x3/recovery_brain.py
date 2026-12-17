"""Private simulator-only reset supervisor (never calls robot, SDK, or SSH)."""
import math

class Recovery:
    stable = .7
    cooldown = 3.0
    warmup = .35

    def __init__(self):
        self.fallen = {}
        self.pending = {}
        self.last = {}
        self.blocked = set()
        self.requests = {}
        self.next_id = 100
        self.safe_after = {}

    def inspect(self, world):
        self.world=world
        now=world["matchTime"]
        for robot in world["robots"]:
            id=robot["id"]
            old=self.fallen.get(id)
            if not robot["fallen"]:
                self.fallen.pop(id,None)
                if id not in self.pending:
                    self.blocked.discard(id)
                continue
            self.blocked.add(id)
            generation = robot["generation"]
            since = old[1] if old and old[0] == generation else now
            self.fallen[id] = generation,since

    def state(self,id,generation):
        old=self.fallen.get(id)
        if not old or old[0] != generation:
            return [0,1,8] # Ready in the virtual walker.
        now=self.world["matchTime"]
        if id in self.pending:
            return [3,0,10]
        if (now-old[1] < self.stable or now-self.last.get(id,-math.inf) < self.cooldown):
            return [1,0,1]
        return [2,1,1]

    def request(self,id,generation,source_ns):
        if self.state(id,generation) != [2,1,1]:
            return
        world=self.world
        robot=next(r for r in world["robots"] if r["id"] == id)
        if not robot["fallen"] or generation != robot["generation"]:
            return
        self.next_id += 1
        req=self.next_id
        self.pending[id]=req
        self.requests[req] = dict(robot=id,generation=generation,match=world["matchEpoch"],
                                  seen_at=self.fallen[id][1],requested_at=world["matchTime"],
                                  brain_requested_ns=source_ns,
                                  before=[robot["x"],robot["y"],robot["position"][2]])
        return req, dict(type="resetRobot",id=id,matchEpoch=world["matchEpoch"],
                         expectedGeneration=generation)

    def settle(self, response):
        event=self.requests.pop(response["id"], None)
        if not event:
            return
        id=event["robot"]
        self.pending.pop(id,None)
        self.last[id]=event["requested_at"]
        if response.get("error"):
            return dict(event,status="failed",reason=response["error"])
        snap=response["snapshot"]
        robot=next(r for r in snap["robots"] if r["id"] == id)
        if robot["fallen"] or robot["generation"] <= event["generation"] or snap["matchEpoch"] != event["match"]:
            return dict(event,status="failed",reason="No fresh upright generation")
        self.blocked.discard(id)
        self.fallen.pop(id,None)
        self.last[id]=snap["matchTime"]
        self.safe_after[id] = robot["generation"], int(round(snap["simTime"]*1e9 + self.warmup*1e9))
        return dict(event,status="stood", at=snap["matchTime"],
                    new_generation=robot["generation"], after=[robot["x"],robot["y"]])

    def permit(self, id, generation, sample_ns):
        if id in self.blocked:
            return False
        guard = self.safe_after.get(id)
        return not guard or (generation >= guard[0] and sample_ns >= guard[1])


class OdometryContinuity:
    # Preserve the externally observed local trajectory across the sim-only reset
    # without reading the actual floating-base position or injecting field pose.
    def __init__(self):
        self.bases={}
        self.last={}

    def update(self,id,generation,sample):
        import math
        base = self.bases.get(id)
        if base is None or base[0] != generation:
            base = generation, self.last.get(id,(0,0,0))
            self.bases[id] = base
        (x,y,yaw), (ox,oy,a) = sample["odom"], base[1]
        s,c = math.sin(a),math.cos(a)
        odom = [ox+c*x-s*y, oy+s*x+c*y, math.remainder(yaw+a, 2*math.pi)]
        self.last[id]=odom
        return {**sample,"odom":odom}

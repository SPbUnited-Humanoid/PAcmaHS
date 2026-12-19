import asyncio
from collections import Counter, OrderedDict
import json
from hashlib import sha256
from pathlib import Path
import math
import os
from recovery_brain import Recovery, OdometryContinuity
import sys
import time
import uuid

if sys.version_info < (3, 11):
    raise SystemExit("RoboCup 3×3 experiment requires Python 3.11 or newer")

root = Path(__file__).resolve().parent
sys.path.insert(0, str(root / "harness-rematch"))
from head_protocol import head_message
from getup.supervisor import ArticulatedRecovery
from team_network import TeamNetworks
K1 = os.getenv("PACMAHS_EXPERIMENT_WORLD_IMAGE", "pacmahs-k1:robocup-3v3-iZ2nOs")
DEMO = "pacmahs-k1:vision"
team_networks = TeamNetworks() if os.getenv("PACMAHS_SIM_TEAM_UDP") == "1" else None
players = [f"{team}-{i}" for team in ("blue", "red") for i in range(1,4)]
duration = float(sys.argv[1]) if len(sys.argv)>1 else 120.
if not math.isfinite(duration) or not 1 <= duration <= 600:
    raise SystemExit("Expected 1–600 seconds of model time")
out = Path(sys.argv[2]).resolve()
out.mkdir()
getup_model = os.getenv("PACMAHS_SIM_GETUP_MODEL_FILE")
getup_options = []
if getup_model:
    model = Path(getup_model).resolve(strict=True)
    if not model.is_file() or model.stat().st_size != 284760 or sha256(model.read_bytes()).hexdigest() != (
        "19d3e756674fd97c3c7b86572b1c297cdfd65a7a05a8be456196bbe4331ea4ab"
    ):
        raise SystemExit("Articulated get-up requires the pinned B-Human K1 tensor file")
    getup_options = ["--mount", f"type=bind,src={model},dst=/sim/getup.f32,readonly",
                     "-e", "PACMAHS_SIM_GETUP_MODEL=/sim/getup.f32"]
recovery = ArticulatedRecovery() if getup_model else Recovery()
odom = OdometryContinuity()
origin_pose = {}
sent = {id: OrderedDict() for id in players}
children, tasks = [], []
latest = {}
moves = Counter()
last_move = {}
last_head = {}
states = {}
failure = asyncio.Event()
ready = {id: asyncio.Event() for id in players}
phase = 3
last_ns = 0
world = None
output = None
writing = asyncio.Lock()

def j(obj): return (json.dumps(obj, separators=(",",":")) + "\n").encode()
def request(request_id, **req): return {"id": request_id, "request": req}
async def send_world(msg):
    async with writing:
        world.stdin.write(j(msg))
        await world.stdin.drain()

run_id = uuid.uuid4().hex[:12]

def name(p): return f"pacmahs-rematch-{run_id}-{p}"
async def docker(id, command):
    net = team_networks.options(id) if team_networks else ["--network", "none"]
    p = await asyncio.create_subprocess_exec("docker","run","--rm","--pull=never","--init","-i",
         *net,"--read-only","--cap-drop","ALL",
         "--security-opt","no-new-privileges","--label",f"local.pacmahs.rematch={run_id}","--name",name(id), "--tmpfs","/tmp:rw,exec,size=180m" if team_networks and id != "world" else "/tmp:rw,size=180m",
         *command, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
         stderr=(out / f"{id}.stderr").open("wb"), limit=4*1024*1024)
    children.append((id,p))
    return p

async def read_actor(id, p):
    async for line in p.stdout:
        if not line.startswith(b"DEMO "): continue
        data = json.loads(line[5:])
        if data.get("ready"):
            ready[id].set()
            continue
        if data.get("stats") or data.get("done"):
            states[id] = data
            with (out / f"{id}.jsonl").open("a") as event_log: print(json.dumps(data), file=event_log)
        if ("move" in data or "head" in data or data.get("get_up") is True) and id in latest and world and phase == 3:
            at, generation, _ = latest[id]
            source = sent[id].get(data["ns"])
            if at - data["ns"] > 180_000_000 or not source or source[0] != generation:
                continue
            if data.get("get_up") is True:
                pending=recovery.request(id,generation,data["ns"])
                if pending:
                    rid,payload=pending
                    await send_world({"id":rid,"request":payload})
                continue
            _, tick = source
            if "head" in data:
                if tick > last_head.get(id, 0) and recovery.permit(id,generation,data["ns"]):
                    last_head[id] = tick
                    await send_world(head_message(id,generation,tick,data["head"]))
                continue
            if (tick <= last_move.get(id,0) or
                not recovery.permit(id,generation,data["ns"])):
                continue
            last_move[id] = tick
            x, y, yaw = data["move"]
            # Reuse the stock MuJoCo controller's bounded input range.
            x, y, yaw = min(1.6,max(-.3,x)), min(.3,max(-.3,y)), min(1.8,max(-1.8,yaw))
            moves[id] += any(abs(v) > .00001 for v in (x,y,yaw))
            await send_world(dict(kind="pacmahs-sim-control",id=id,generation=generation,
                      tick=tick,codeStatus="running",vx=x,vy=y,vyaw=yaw))
    if phase == 3:
        print("unexpected actor exit",id,await p.wait(),flush=True)
        failure.set()

async def execute():
    global phase, world, last_ns
    children_ready = asyncio.gather(*(ready[id].wait() for id in players))
    for id in players:
        team, player = id.split("-")
        actor = await docker(id, ["--mount", f"type=bind,src={root}/harness-rematch,dst=/h,readonly",
             "-e","PYTHONPATH=/h","-e","PYTHONDONTWRITEBYTECODE=1","--entrypoint","bash",DEMO,
             "-ec",'source /opt/ros/humble/setup.bash && source install/setup.bash && exec python3 /h/roster.py "$@"',"k1-test","66" if team=="blue" else "67",player])
        tasks.append(asyncio.create_task(read_actor(id, actor)))
    startup_failed = asyncio.create_task(failure.wait())
    try:
        done, _ = await asyncio.wait([children_ready, startup_failed], timeout=66, return_when=asyncio.FIRST_COMPLETED)
        if children_ready not in done or failure.is_set():
            raise RuntimeError("Not every genuine demo stack started; check logs")
        await children_ready
    finally:
        for task in (children_ready, startup_failed):
            if not task.done(): task.cancel()
        await asyncio.gather(children_ready, startup_failed, return_exceptions=True)
    print("Six isolated vision+brain+GC processes ready.",flush=True)
    links = {id:p for id,p in children}
    world = await docker("world",[*getup_options,"-e","LP_NUM_THREADS=3",K1,"--demo-match"])
    start = time.monotonic()
    sent_snap = 0
    moved = set()
    started = False
    with (out / "trace.jsonl").open("w",buffering=1) as trace, (out / "events.jsonl").open("w",buffering=1) as events:
        def record(event):
            print(json.dumps(event),file=events)
            print("EVENT",json.dumps(event),flush=True)
        async for line in world.stdout:
            if failure.is_set(): raise RuntimeError("A genuine demo stack stopped")
            d = json.loads(line)
            k = d["kind"]
            if k == "pacmahs-sim-ready":
                if getup_model and not d["snapshot"].get("articulatedGetUp"):
                    raise RuntimeError("The chosen physics image lacks articulated get-up; no pose-reset fallback")
                await send_world(request(1,type="setPaused",paused=True))
                await send_world(request(2,type="configureMatch",format="teams",working="all"))
                await send_world(request(3,type="setSpeed",speed=.5))
                continue
            if k == "pacmahs-sim-response":
                rid=d["id"]
                if (1 <= rid <= 7 or 10 <= rid <= 16) and d.get("error"):
                    raise RuntimeError(f"Unable to set up roster: {d['error']}")
                if rid == 3:
                    snap=d["snapshot"]
                    orig={r["id"]:r for r in snap["robots"]}
                    lineup=[
                        ("blue-3",-6.45,0.),("red-3",6.45,0.),
                        ("blue-1",-.75,0.),("blue-2",-1.75,1.6),
                        ("red-1",3.,-.6),("red-2",3.6,1.6),
                    ]
                    for jid, (id,x,y) in enumerate(lineup,10):
                        await send_world(request(jid,type="moveRobot",id=id,x=x,y=y,
                            matchEpoch=snap["matchEpoch"], expectedGeneration=orig[id]["generation"]))
                    await send_world(request(16,type="moveBall",x=.06,y=0.,matchEpoch=snap["matchEpoch"]))
                    await send_world(request(6,type="scene3dSnapshot"))
                if rid == 6:
                    snap=d["snapshot"]
                    orig={r["id"]:r for r in snap["robots"]}
                    for id,x,y in [("blue-3",-6.45,0.),("red-3",6.45,0.),
                                   ("blue-1",-.75,0.),("blue-2",-1.75,1.6),
                                   ("red-1",3.,-.6),("red-2",3.6,1.6)]:
                        yaw=0. if id.startswith("blue") else math.pi
                        r=orig[id]
                        assert not r["fallen"] and math.isclose(r["x"],x,abs_tol=.01) and abs(r["y"]-y)<.01
                        assert abs(math.remainder(r["yaw"]-yaw,2*math.pi))<.03, (id,r["yaw"])
                        origin_pose[id]={"x":r["x"],"y":r["y"],"yaw":r["yaw"]}
                    assert abs(snap["ball"]["x"]-.06)<.01 and abs(snap["ball"]["y"])<.01
                    # A single known lineup calibration. The two teams share
                    # the -X own-goal convention; rotate red's spawn by pi.
                    # Later messages carry only sensor odometry, not field pose.
                    for id,r in orig.items():
                        sign=-1 if id.startswith("red-") else 1
                        odom.last[id]=(sign*r["x"]/.8,sign*r["y"]/.8,0.)
                    record(dict(kind="attack_spawns",matchTime=snap["matchTime"],poses=origin_pose,ball=[.06,0.]))
                    trace.write(json.dumps(snap,separators=(",",":"))+"\n")
                    await send_world(request(7,type="setPaused",paused=False))
                if rid == 7:
                    started=True
                if rid in (40,80):
                    record(dict(kind="ball",target_time=rid,response=d.get("error") or "moved",
                                actual_time=(d.get("snapshot") or {}).get("matchTime")))
                event=recovery.settle(d)
                if event:
                    record(dict(kind="recovery",**event))
                if rid >= 10000 and d.get("snapshot"):
                    snap=d["snapshot"]
                    for robot in snap["robots"]:
                        id = robot["id"]
                        robot["codeStatus"] = "running" if latest.get(id) and states.get(id,{}).get("detections",0) else "starting"
                    trace.write(json.dumps(snap,separators=(",",":"))+"\n")
                    for event in recovery.inspect(snap) or ():
                        record(dict(kind="recovery", **event))
                    if snap["matchTime"] >= duration:
                        break
                continue
            if k != "demo-sensors" or not started: continue
            tick=d["tick"]
            if len(d["robots"]) != 6: raise RuntimeError("Roster is not six")
            for robot in d["robots"]:
                id,sample=robot["id"],robot["sample"]
                last_ns=sample["ns"]
                generation=robot["generation"]
                latest[id]=(sample["ns"],generation,tick)
                sent[id][sample["ns"]]=(generation,tick)
                if len(sent[id])>10:
                    sent[id].popitem(last=False)
                links[id].stdin.write(j({"phase":3,"sample":odom.update(id,generation,sample),
                                         "recovery":recovery.state(id,generation)}))
            await asyncio.gather(*(links[id].stdin.drain() for id in players))
            if tick - sent_snap >= 5:
                sent_snap=tick
                await send_world(request(10000+tick,type="scene3dSnapshot"))
                if tick % 500 < 5: print("sim",round(last_ns/1e9,2),"wall",round(time.monotonic()-start,1),"moves",dict(moves),flush=True)
    phase=4
    if last_ns < duration*10**9: raise RuntimeError("Physics ended before requested simulation duration")
    print(json.dumps(dict(simSeconds=last_ns/1e9,wallSeconds=time.monotonic()-start,nonzeroMoves=dict(moves),actors=states)),flush=True)

async def main():
    try:
        if team_networks: await team_networks.open()
        await asyncio.wait_for(execute(), timeout=max(1200, duration * 30))
    finally:
        global phase
        phase=4
        for id,p in children:
            p.stdin.close()
        for id,p in children:
            try: await asyncio.wait_for(p.wait(),timeout=5)
            except TimeoutError:
                cleanup = await asyncio.create_subprocess_exec("docker","rm","-f",name(id),stdout=asyncio.subprocess.DEVNULL,stderr=asyncio.subprocess.DEVNULL)
                await cleanup.wait()
                await p.wait()
        if team_networks: await team_networks.close()

asyncio.run(main())

"""One-stock-brain head test: isolated ROS nodes, MuJoCo JPEGs, no Move forwarded."""
import argparse
import asyncio
import base64
import json
import math
from pathlib import Path
from statistics import median
import tempfile

from recovery_brain import Recovery

PLAY = 3
PROGRAM = "source /opt/ros/humble/setup.bash && source install/setup.bash && exec python3 /h/roster.py 66 1"
# Relative to the standard single-robot origin. The test only moves the ball.
STAGES = (
    (0.0, "field_scan", 0, (-1.0, 0.0)),
    (4.4, "ready", 1, None),
    (6.0, "find_left", PLAY, (0.71, 1.02)),
    (14.2, "lost", PLAY, (-1.0, 0.0)),
    (18.2, "find_right", PLAY, (0.71, -1.02)),
)
END = 26.4


def j(row):
    return (json.dumps(row, separators=(",", ":"), allow_nan=False) + "\n").encode()


async def probe(args):
    out = args.out.resolve()
    out.mkdir(mode=0o700)
    suffix = out.name
    if not suffix.replace("-", "").replace("_", "").isalnum() or len(suffix) > 50:
        raise ValueError("use a short alphanumeric output directory name")
    jobs = []
    recovery = Recovery()
    stage, phase = "field_scan", 0
    events, samples, head_requests = [], [], []
    started = False
    current = None
    sent = {}
    ready = asyncio.Event()
    final_requested = False

    async def start(role, *spec):
        name = f"pacmahs-head-{suffix}-{role}"
        with (out / f"{role}.stderr").open("wb") as err:
            p = await asyncio.create_subprocess_exec(
                "docker", "run", "--rm", "--pull=never", "--init", "-i", "--network", "none",
                "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                "--name", name, "--tmpfs", "/tmp:rw,size=180m", *spec,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=err,
                limit=4 * 1024 * 1024,
            )
        jobs.append((name, p))
        return p

    with (out / "observations.jsonl").open("wb", buffering=0) as trace:
        def log(row):
            trace.write(j(row))

        actor_task = None
        try:
            with tempfile.TemporaryDirectory(prefix="pacmahs-head-probe-") as tmp:
                # Bind only these reviewed harness sources and the designated tuning file.
                staged = Path(tmp)
                staged.chmod(0o755)
                for name in ("camera.py", "head_protocol.py", "referee.py", "roster.py",
                             "scenario.py", "team_network.py"):
                    data = (Path(__file__).resolve().parent / "harness-rematch" / name).read_bytes()
                    (staged / name).write_bytes(data)
                (staged / "k1-real-brain.yaml").write_bytes(args.config.resolve().read_bytes())
                actor = await start("actor", "--mount", f"type=bind,src={staged},dst=/h,readonly",
                                    "-e", "PACMAHS_HEAD_PROBE=1", "-e", "PYTHONDONTWRITEBYTECODE=1",
                                    "-e", "PYTHONPATH=/h", "--entrypoint", "bash", args.demo, "-ec", PROGRAM)

                async def world_input(row):
                    world.stdin.write(j(row))
                    await world.stdin.drain()

                async def read_actor():
                    async for line in actor.stdout:
                        if not line.startswith(b"DEMO "):
                            continue
                        data = json.loads(line[5:])
                        if data.get("ready"):
                            ready.set()
                        ns = data.get("ns", 0)
                        source = sent.get(ns)
                        if "head" in data and source and current and current[0] - ns <= 180_000_000:
                            _, id, generation, tick = source
                            if source[0] == stage:
                                p, y = data["head"]
                                await world_input(dict(kind="pacmahs-sim-head-position", id=id,
                                    generation=generation, tick=tick, pitch=p, yaw=y))
                                recorded = dict(kind="command", phase=stage, ns=ns, pitch=p, yaw=y)
                                log(recorded)
                                head_requests.append(recorded)
                        if "vision" in data or data.get("stats") or data.get("done"):
                            row = dict(kind="actor", stage=source[0] if source else stage, **data)
                            log(row)
                            events.append(row)

                actor_task = asyncio.create_task(read_actor())
                wait_ready = asyncio.create_task(ready.wait())
                done, _ = await asyncio.wait([actor_task, wait_ready], timeout=55, return_when=asyncio.FIRST_COMPLETED)
                if wait_ready not in done:
                    wait_ready.cancel()
                    await asyncio.gather(wait_ready, return_exceptions=True)
                    raise RuntimeError(f"RoboCup nodes failed to become ready; see {out / 'actor.stderr'}")
                world = await start("physics", "-e", "LP_NUM_THREADS=3", args.physics, "--demo-match")

                async def req(rid, **request):
                    await world_input({"id": rid, "request": request})

                initial, final = None, None
                stage_i, pending, jpeg_count = 0, None, 0
                async for line in world.stdout:
                    if actor_task.done():
                        actor_task.result()
                        raise RuntimeError("RoboCup actor exited before the fixture ended")
                    d = json.loads(line)
                    if d["kind"] == "pacmahs-sim-ready":
                        await req(1, type="setPaused", paused=True)
                        await req(2, type="setSpeed", speed=.5)
                        await req(3, type="scene3dSnapshot")
                    elif d["kind"] == "pacmahs-sim-response":
                        if d.get("error"):
                            raise RuntimeError(d["error"])
                        rid = d["id"]
                        if rid == 3:
                            initial = d["snapshot"]["robots"][0]
                            await req(4, type="moveBall", x=initial["x"] - 1., y=initial["y"])
                            await req(5, type="setPaused", paused=False)
                        elif rid == 5:
                            started = True
                        elif pending and rid == pending:
                            stage, phase = STAGES[stage_i][1:3]
                            log(dict(kind="stage", stage=stage, phase=phase, ns=current[0]))
                            pending = None
                        elif rid == 100:
                            final = d["snapshot"]["robots"][0]
                            break
                    elif d["kind"] == "demo-sensors" and started:
                        tick = d["tick"]
                        robot, = d["robots"]
                        s = robot["sample"]
                        ns = s["ns"]
                        current = (ns, robot["id"], robot["generation"], tick)
                        t = ns / 1e9
                        if pending is None and stage_i + 1 < len(STAGES) and t >= STAGES[stage_i + 1][0]:
                            stage_i += 1
                            _, new_stage, new_phase, offset = STAGES[stage_i]
                            if offset is None:
                                stage, phase = new_stage, new_phase
                                log(dict(kind="stage", stage=stage, phase=phase, ns=ns))
                            else:
                                pending = 10 + stage_i
                                await req(pending, type="moveBall", x=initial["x"] + offset[0],
                                          y=initial["y"] + offset[1])
                        sent[ns] = (stage, *current[1:])
                        if len(sent) > 32:
                            sent.pop(next(iter(sent)))
                        actor.stdin.write(j(dict(phase=phase, sample=s, recovery=recovery.state(
                            robot["id"], robot["generation"]))))
                        await actor.stdin.drain()
                        if "jpeg" in s:
                            jpeg_count += 1
                            if args.frames:
                                (out / f"rgb-{ns:011d}.jpg").write_bytes(base64.b64decode(s["jpeg"], validate=True))
                            row = dict(kind="sample", ns=ns, stage=stage, yaw=s["q"][0], pitch=s["q"][1])
                            samples.append(row)
                            log(row)
                        if t >= END and not final_requested:
                            final_requested = True
                            await req(100, type="scene3dSnapshot")
                if not initial or not final or not jpeg_count:
                    raise RuntimeError("incomplete diagnostic")
                summary = analyze(samples, events, head_requests, initial, final)
                (out / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
                print(json.dumps(summary, indent=2))
                if not summary["pass"]:
                    raise AssertionError("stock search/track/scan diagnostic did not pass; see observations.jsonl")
        finally:
            for _, p in jobs:
                p.stdin.close()
            for name, p in jobs:
                try:
                    await asyncio.wait_for(p.wait(), timeout=6)
                except asyncio.TimeoutError:
                    stop = await asyncio.create_subprocess_exec("docker", "rm", "-f", name,
                        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
                    await stop.wait()
                    await p.wait()
            if actor_task is not None:
                await asyncio.gather(actor_task, return_exceptions=True)


def analyze(samples, events, head, initial, final):
    commands = {s: [x for x in head if x["phase"] == s] for _, s, *_ in STAGES}
    detected = {
        s: [v for v in events if v["stage"] == s and v.get("vision") and v["vision"][0] >= 50.]
        for _, s, *_ in STAGES
    }
    out = {}
    for _, s, *_ in STAGES:
        q = [x["yaw"] for x in samples if x["stage"] == s]
        y = [h["yaw"] for h in commands[s]]
        v = detected[s]
        out[s] = dict(frames=len(q), accepted_ball_frames=len(v), head_commands=len(y),
                      cmd_yaw_range=[min(y), max(y)] if y else None,
                      actual_yaw_range=[min(q), max(q)] if q else None,
                      first_ball=v[0] if v else None,
                      last_ball=v[-1] if v else None)
    distance = math.hypot(final["x"]-initial["x"], final["y"]-initial["y"])
    yaw = abs(math.remainder(final["yaw"]-initial["yaw"], 2*math.pi))
    scan = out["field_scan"]
    left, right = out["find_left"], out["find_right"]
    tracking = {}
    for side in ("find_left", "find_right"):
        if len(detected[side]) < 4:
            continue
        first = detected[side][0]["ns"]
        latest_ns = detected[side][-1]["ns"]
        # The stock six-pose search sends exactly -1.1, 0, +1.1.
        # An exterior visible ball can request an intermediate absolute yaw.
        n = sum(1 for x in commands[side]
                if first <= x["ns"] <= latest_ns + 250_000_000
                and min(abs(x["yaw"] - v) for v in (-1.1, 0., 1.1)) > .04)
        # 544x448 is the actual MuJoCo head image, so its horizontal center is 272.
        errors = [abs(v["vision"][1] - 272.) for v in detected[side]]
        tracking[side] = dict(commands=n, initial_error_px=errors[0],
                              final_error_px=median(errors[-3:]))
    phases = {v["game"][-1][0] for v in events if v.get("game")}
    searches_when_lost = any(v.get("decision") == ["striker-find"]
                             for v in events if v["stage"] == "lost")
    checks = dict(game_phases={0, 1, PLAY} <= phases,
                  scan=bool(scan["actual_yaw_range"] and scan["actual_yaw_range"][0] < -.25
                            and scan["actual_yaw_range"][1] > .25),
                  finds_left=left["accepted_ball_frames"] > 0,
                  finds_right=right["accepted_ball_frames"] > 0,
                  loses=not any(v["ns"] > 15_000_000_000 for v in detected["lost"]),
                  searches_when_lost=searches_when_lost,
                  tracks=len(tracking) == 2 and all(
                      v["commands"] and v["final_error_px"] < .8 * v["initial_error_px"]
                      for v in tracking.values()),
                  fixed_body=distance < .15 and yaw < .12 and not final["fallen"])
    return {"pass": all(checks.values()), "checks": checks, "body_displacement_m": distance,
            "body_yaw_delta_rad": yaw, "tracking": tracking, "stages": out}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("config", type=Path, help="existing robot tuning; never committed")
    cli.add_argument("out", type=Path, help="new private directory for the diagnostics")
    cli.add_argument("--physics", required=True, help="already-built image including the demo head patches")
    cli.add_argument("--demo", default="pacmahs-k1:vision", help="already-built stock demo image")
    cli.add_argument("--frames", action="store_true", help="retain the genuine RGB JPEGs")
    asyncio.run(asyncio.wait_for(probe(cli.parse_args()), timeout=240))

"""Close the soccer loop over pipes; base truth stays in this test process."""
import argparse
from collections import defaultdict, deque
from contextlib import contextmanager, ExitStack
import json
import math
import os
import re
from queue import Empty, Queue
import subprocess
import sys
from threading import Thread
import time
from uuid import uuid4

ZERO = [0, 0, 0]
# The existing model fixture hides the ball at 2 s and restores it at 5 s; repeats at 10 s.
PHASES = ((2., "approach"), (5., "hidden"), (6.6, "return"), (8., "finished"),
          (11.5, "restart"))


@contextmanager
def container(image, *args):
    if not re.fullmatch(r"[a-z0-9][a-z0-9._/-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]*", image):
        raise ValueError(f"Expected a tagged Docker image, got {image!r}")
    name = f"pacmahs-k1-loop-{uuid4().hex[:12]}"
    command = ["docker", "run", "--rm", "--name", name, "--init", "-i", "--network", "none",
               "--read-only", "--cap-drop", "ALL", "--tmpfs", "/tmp:rw,size=64m", image, *args]
    proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, bufsize=1)
    try:
        yield proc
    finally:
        if proc.poll() is None:
            subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=15)
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        for f in (proc.stdin, proc.stdout, proc.stderr):
            f.close()


def attach(proc, prefix, events):
    def read(stream, label):
        for line in stream:
            events.put((label, line))
        events.put((label, None))

    for channel, stream in (("output", proc.stdout), ("error", proc.stderr)):
        Thread(target=read, args=(stream, f"{prefix}/{channel}"), daemon=True).start()


def send(proc, record):
    print(json.dumps(record, separators=(",", ":"), allow_nan=False), file=proc.stdin, flush=True)


def log(*args):
    print(*args, file=sys.stderr, flush=True)


def phase_at(ns, loss_ns):
    time_s = ns / 1e9
    if time_s >= 11.5:
        return None
    if loss_ns is not None and ns > loss_ns:
        return "lost"
    return next(name for end, name in PHASES if time_s < end)


def matches(status, phase, decision, threshold):
    chosen = [s for s in status[phase] if s["decision"] == decision and s["score"] is not None
              and (s["score"] >= 50) == threshold]
    if not chosen:
        raise AssertionError(f"ROS vision/brain, {phase}: {decision} with Ball >= 50% {threshold}"
                             f" expected, received {status[phase][-4:]}")
    if decision == "striker-chase":
        forward = [s for s in chosen if s["requested"] and s["requested"][0] > 0]
        if not forward:
            raise AssertionError(f"brain Move, {phase}: expected forward Move; latest {chosen[-4:]}")
        chosen = forward
    log(f"verified {phase}: {chosen[-1]}")


def verify(status, physics, vision_only):
    for phase in ("approach", "return"):
        matches(status, phase, "striker-chase", True)
    matches(status, "hidden", "striker-find", False)
    last = status["finished"][-1:] or [{}]
    if last[0].get("game") != [4, 0, 0] or last[0].get("requested") != ZERO:
        raise AssertionError(f"GameController FINISHED: expected state 4 and zero request; got {last}")
    if vision_only:
        return

    def tail(phase, windows=25):
        rows = physics[phase]
        if len(rows) < windows:
            raise AssertionError(f"MuJoCo {phase}: need {windows} samples, got {len(rows)}")
        return rows[-windows:]

    movement = [r for r in physics["approach"] if r["move"][0] > 0]
    if len(movement) < 10:
        raise AssertionError(f"MuJoCo approach: expected >=10 applied forward samples, got {len(movement)}")
    x, y, yaw = movement[0]["pose"]
    xf, yf, _ = movement[-1]["pose"]
    progress = math.cos(yaw) * (xf - x) + math.sin(yaw) * (yf - y)
    if progress < .05:
        raise AssertionError(f"MuJoCo approach: expected >= 0.05 m forward, got {progress:.3f} m")
    log(f"MuJoCo approach moved {progress:.3f} m forward")
    for phase in ("finished", "lost"):
        records = tail(phase)
        if any(s["move"] != ZERO for s in records):
            raise AssertionError(f"MuJoCo {phase}: applied Move not zero: {records[-4:]}")
        distance = math.dist(records[0]["pose"][:2], records[-1]["pose"][:2])
        if distance >= .06:
            raise AssertionError(f"MuJoCo {phase}: expected < 0.06 m drift in final 0.5 s, got {distance:.3f}")
        log(f"MuJoCo {phase}: zero Move; drift {distance:.3f} m / 0.48 s")
    if not physics["lost"] or tail("restart", 3)[-1]["move"] == ZERO:
        raise AssertionError("MuJoCo before loss: did not cut the stream while a nonzero Move was applied")


def run(vision_only, stream, play=False):
    events = Queue()
    diagnostic = deque(maxlen=18)
    status, physics = defaultdict(list), defaultdict(list)
    phase = "approach"
    with ExitStack() as stack:
        def receive(timeout):
            try:
                return events.get(timeout=timeout)
            except Empty as error:
                raise RuntimeError(f"{phase}: no Docker pipe activity; {list(diagnostic)}") from error

        vision = stack.enter_context(container(
            os.getenv("PACMAHS_VISION_IMAGE", "pacmahs-k1:vision"), "--loop"))
        attach(vision, "ros", events)
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            channel, line = receive(max(.01, deadline - time.monotonic()))
            if line is None:
                raise RuntimeError(f"{channel}: vision startup ended; {list(diagnostic)}")
            if channel == "ros/output" and line.startswith("K1-LOOP "):
                if json.loads(line[8:]).get("ready"):
                    break
            else:
                diagnostic.append((channel, line.rstrip()[-600:]))
        else:
            raise RuntimeError(f"vision startup timeout; {list(diagnostic)}")
        flags = [] if vision_only else ["--loop"]
        if not play:
            flags.append("--scenario")
        sim = stack.enter_context(container(os.getenv("PACMAHS_SIM_IMAGE", "pacmahs-k1:sim"),
                                            "--camera", *flags))
        attach(sim, "sim", events)
        ns = 0
        loss_ns = 9_480_000_000 if vision_only else None
        deadline = time.monotonic() + 65
        while play or time.monotonic() < deadline:
            channel, line = receive(5.)
            if line is None:
                raise RuntimeError(f"{channel} closed during {phase}; {list(diagnostic)}")
            if channel == "sim/output":
                sample = json.loads(line)
                if sample["ns"] <= ns:
                    raise RuntimeError(f"MuJoCo {phase}: bad stamp {sample['ns']} after {ns}")
                ns = sample["ns"]
                next_phase = "play" if play else phase_at(ns, loss_ns)
                if not play and next_phase != "lost" and loss_ns is None and ns >= 9_500_000_000:
                    raise AssertionError("MuJoCo restart: no nonzero applied Move by 9.5 s; cannot test stream loss")
                if next_phase is None and (vision_only or (physics["lost"] and
                                                           physics["lost"][-1]["ns"] >= ns - 80_000_000)):
                    break
                if next_phase is not None and next_phase != phase:
                    log(f"input: {phase} -> {next_phase} ({ns / 1e9:g} s)")
                    phase = next_phase
                if stream:
                    print(json.dumps(sample, separators=(",", ":"), allow_nan=False), flush=True)
                if phase != "lost":
                    send(vision, {"phase": phase, "sample": sample})
            elif channel == "ros/output" and line.startswith("K1-LOOP "):
                msg = json.loads(line[8:])
                if "move" in msg:
                    if not vision_only:
                        send(sim, msg["move"])
                elif not play:
                    status[msg["phase"]].append(msg)
            elif channel == "sim/error" and line.startswith('{"'):
                msg = json.loads(line)
                if {"ns", "pose", "move", "odom"} <= msg.keys():
                    if play:
                        continue
                    step = msg["ns"]
                    physics[phase_at(step, loss_ns)].append(msg)
                    if loss_ns is None and 8_500_000_000 <= step < 9_480_000_000 and msg["move"] != ZERO:
                        loss_ns = step
                else:
                    diagnostic.append((channel, line.rstrip()[-600:]))
            else:
                diagnostic.append((channel, line.rstrip()[-600:]))
        else:
            raise RuntimeError(f"timeout in {phase}; last sample {ns}; {list(diagnostic)}")
        for stage, rows in status.items():
            log(f"ROS {stage}: {rows[-1]}")
        verify(status, physics, vision_only)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vision-only", action="store_true",
                        help="diagnose real ROS inputs with the original standing image; skip dynamics")
    parser.add_argument("--stream", action="store_true",
                        help="also emit ordinary simulator telemetry on stdout, never pose truth")
    parser.add_argument("--play", action="store_true",
                        help="run one simulated robot continuously without test ball resets")
    options = parser.parse_args()
    if options.play and (options.vision_only or not options.stream):
        parser.error("--play requires --stream and is incompatible with --vision-only")
    try:
        run(options.vision_only, options.stream, options.play)
    except KeyboardInterrupt:
        if not options.play:
            raise

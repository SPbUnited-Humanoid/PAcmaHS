"""Drive the simulation-only policy and assert that the base moves and comes to rest."""
import json
import math
import queue
import subprocess
import sys
import threading
import time

IMAGE = sys.argv[1] if len(sys.argv) > 1 else "pacmahs-k1:sim"


def distance(a, b):
    return math.dist(a["pose"][:2], b["pose"][:2])


def yaw(a, b):
    return math.remainder(b["pose"][2] - a["pose"][2], 2 * math.pi)


def run(process):
    lines = queue.Queue()

    def read_trace():
        for line in process.stderr:
            lines.put(line)
        lines.put(None)

    threading.Thread(target=read_trace, daemon=True).start()

    def sample(stage):
        try:
            line = lines.get(timeout=10)
        except queue.Empty as err:
            raise RuntimeError(f"{stage}: timed out awaiting MuJoCo pose") from err
        if line is None or not line.startswith("{"):
            raise RuntimeError(f"{stage}: expected MuJoCo pose; received {line!r}")
        return json.loads(line)

    def send(command):
        process.stdin.write(command + "\n")
        process.stdin.flush()

    def phase(stage, n, command=None):
        rows = []
        for i in range(n):
            if command is not None and i % 2 == 0:
                send(command)
            rows.append(sample(stage))
        return rows

    first = sample("startup")
    standing = phase("stand", 100, "[0,0,0]")
    walk = phase("forward", 150, "[0.45,0,0]")
    stop = phase("stand after forward", 100, "[0,0,0]")
    turn = phase("left turn", 100, "[0,0,0.5]")
    # Invalid commands must not renew the latest valid command's validity.
    stale = phase("malformed input / watchdog", 100, "[0,false,1]")
    more = phase("resume", 50, "[0.3,0,0]")
    process.stdin.close()
    eof = phase("closed input", 100)

    checks = [
        ("initial zero command holds position", distance(first, standing[-1]) < 0.06, standing[-1]),
        ("forward Move advances physically by at least 0.5 m",
         walk[-1]["move"] == [0.45, 0, 0] and walk[-1]["pose"][0] - standing[-1]["pose"][0] > 0.5, walk[-1]),
        ("explicit zero settles within 3 cm in last 0.5 s",
         stop[-1]["move"] == [0, 0, 0] and distance(stop[-26], stop[-1]) < 0.03, stop[-1]),
        ("positive yaw Move turns physically by at least 0.5 rad",
         turn[-1]["move"] == [0, 0, 0.5] and yaw(stop[-1], turn[-1]) > 0.5, turn[-1]),
        ("invalid input expires; 0.5 s terminal yaw change < 0.1 rad",
         stale[24]["move"] == [0, 0, 0] and abs(yaw(stale[-26], stale[-1])) < 0.1, stale[-1]),
        ("fresh input resumes then EOF clears promptly and settles",
         more[-1]["move"] == [0.3, 0, 0] and eof[9]["move"] == [0, 0, 0]
         and distance(eof[-26], eof[-1]) < 0.03, eof[-1]),
    ]
    for requirement, ok, actual in checks:
        if not ok:
            raise AssertionError(f"{IMAGE} --loop: expected {requirement}; final sample {actual!r}")
        print(f"{requirement}: t={actual['ns'] * 1e-9:.2f} s, base={actual['pose']}, Move={actual['move']}")


def main():
    name = f"pacmahs-k1-movement-{time.monotonic_ns()}"
    args = ["docker", "run", "--rm", "--name", name, "--network", "none", "--read-only", "--cap-drop",
            "ALL", "-i", IMAGE, "--loop"]
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                          stderr=subprocess.PIPE, text=True) as process:
        try:
            run(process)
        finally:
            # Remove only this test's named disposable container if still running.
            subprocess.run(["docker", "stop", "-t", "1", name], capture_output=True, timeout=10)
            process.wait(timeout=10)


if __name__ == "__main__":
    main()

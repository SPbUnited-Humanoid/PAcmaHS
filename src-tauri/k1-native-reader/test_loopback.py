"""Validate the sidecar's NDJSON over DDS on loopback; no physical devices."""
import json
import queue
import random
import re
import subprocess
import sys
import threading
import time
from contextlib import ExitStack, contextmanager


@contextmanager
def process(args):
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as child:
        try:
            yield child
        finally:
            child.stdin.close()
            try:
                assert child.wait(timeout=3) == 0
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
                raise


def channel(p):
    lines = queue.Queue()

    def receive():
        for line in p.stdout:
            lines.put(line)
        lines.put(None)

    threading.Thread(target=receive, daemon=True).start()
    return lines


reader, writer = sys.argv[1:]
assert subprocess.check_output([reader, "--protocol-version"], text=True).strip() == "1"
args = ["127.0.0.1", str(random.randrange(100, 145))]
assert subprocess.run([reader, *args], capture_output=True).returncode == 2

def discover(wait_ms):
    record = json.loads(subprocess.check_output(
        [reader, "--discover", *args, str(wait_ms)], text=True, timeout=wait_ms / 1000 + 4
    ))
    assert record["kind"] == "discovery"
    assert record["version"] == 1
    return record["data"]


assert discover(250) == {"lowStateParticipants": [], "batteryParticipants": []}
assert subprocess.run([reader, "--discover", *args, "15001"], capture_output=True).returncode == 1

with ExitStack() as stack:
    p1 = stack.enter_context(process([writer, *args, "73"]))
    p2 = stack.enter_context(process([writer, *args, "21"]))
    low_guid = channel(p1).get(timeout=5).strip()
    battery_guid = channel(p2).get(timeout=5).strip()
    assert re.fullmatch(r"[a-f0-9]{32}", low_guid)
    assert re.fullmatch(r"[a-f0-9]{32}", battery_guid)
    assert low_guid != battery_guid
    p = stack.enter_context(process([reader, *args, low_guid, battery_guid]))
    lines = channel(p)
    counts = {"battery": 0, "low_state": 0}
    deadline = time.monotonic() + 8
    while min(counts.values()) < 4:
        line = lines.get(timeout=max(0.001, deadline - time.monotonic()))
        assert line is not None, p.poll()
        record = json.loads(line)
        assert record["version"] == 1
        counts[record["kind"]] += 1
        data = record["data"]
        # LowState must come from the selected first publisher, battery from
        # the independently selected second. Both publish both topics.
        if record["kind"] == "battery":
            assert data == {"percent": 21, "voltageV": 48, "currentA": -2}
        else:
            assert data["imu"] == {"rpy": [0, 0, 0], "gyro": [0, 0, 0], "acc": [0, 0, 9.8125]}
            assert len(data["serial"]) == 22
            assert data["serial"][0] == {
                "positionRad": 0.25, "velocityRadS": -0.5, "estimatedTorqueNm": 1.25,
                "motorModeRaw": 3, "motorTemperatureRaw": 43,
            }
    expected = sorted([low_guid, battery_guid])
    assert discover(3000) == {"lowStateParticipants": expected, "batteryParticipants": expected}
    no_battery = channel(stack.enter_context(process([reader, *args, low_guid])))
    for _ in range(4):
        assert json.loads(no_battery.get(timeout=4))["kind"] == "low_state"

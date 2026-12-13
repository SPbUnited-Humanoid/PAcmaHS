"""Measure foot/IMU odometry against MuJoCo pose diagnostics, never fed back as input."""
import argparse
import json
import math
import subprocess


def relative_pose(before, after):
    dx, dy = [q - p for p, q in zip(before[:2], after[:2])]
    c, s = math.cos(before[2]), math.sin(before[2])
    return c * dx + s * dy, -s * dx + c * dy, math.remainder(after[2] - before[2], math.tau)


def sample_phases(image, platform):
    command = ["docker", "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL"]
    if platform:
        command += ["--platform", platform]
    result = subprocess.run([*command, image, "--odometry-test"], capture_output=True, text=True, timeout=120)
    if result.returncode:
        raise RuntimeError(f"{image}: --odometry-test exited {result.returncode}: {result.stderr[-2000:]}")
    samples = [json.loads(line) for line in result.stderr.splitlines()]
    telemetry = [json.loads(line) for line in result.stdout.splitlines()]
    assert len(samples) == len(telemetry) == 650, f"expected 650 paired rows; found {len(samples)}, {len(telemetry)}"

    phases = [
        ("standing", 100, [0, 0, 0]),
        ("straight", 250, [0.45, 0, 0]),
        ("settling after straight", 350, [0, 0, 0]),
        ("turn", 450, [0, 0, 0.5]),
        ("settling after turn", 550, [0, 0, 0]),
        ("stopped", 650, [0, 0, 0]),
    ]
    first = 0
    for phase, end, expected in phases:
        for i in range(first, end):
            sample = samples[i]
            assert sample["ns"] == telemetry[i]["ns"] == (i + 1) * 20_000_000, f"{phase}: bad timestamp: {sample}"
            assert sample["move"] == expected, f"{phase} at {sample['ns']} ns: expected {expected}, got {sample['move']}"
            assert "pose" not in telemetry[i] and sample["odom"] == telemetry[i]["odom"], (
                f"{phase} at {sample['ns']} ns: pose leaked or estimates disagree"
            )
            for field in ("pose", "odom"):
                assert len(sample[field]) == 3 and all(map(math.isfinite, sample[field])), (
                    f"{phase} at {sample['ns']} ns: invalid {field} {sample[field]}"
                )
        yield phase, samples[max(0, first - 1)], samples[end - 1]
        first = end


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image")
    parser.add_argument("--platform", choices=("linux/arm64", "linux/amd64"))
    args = parser.parse_args()
    limits = {"standing": (0.002, 0.002), "straight": (0.10, 0.04), "turn": (0.10, 0.04),
              "settling after straight": (0.05, 0.03), "settling after turn": (0.05, 0.03),
              "stopped": (0.01, 0.01)}
    failures = []
    print(f"{args.image} | phase | ns (start..end) | MuJoCo [m,m,rad] | estimate [m,m,rad] "
          "| position error [m] | yaw error [rad]")
    for title, start, end in sample_phases(args.image, args.platform):
        pose = relative_pose(start["pose"], end["pose"])
        estimate = relative_pose(start["odom"], end["odom"])
        planar = math.dist(pose[:2], estimate[:2])
        angle = abs(math.remainder(pose[2] - estimate[2], math.tau))
        print(f"{title} | {start['ns']}..{end['ns']} | {pose!r} | {estimate!r} | {planar:.6g} | {angle:.6g}",
              flush=True)
        pos_tol, yaw_tol = limits[title]
        if planar > pos_tol or angle > yaw_tol:
            failures.append(f"{title}: wanted error <= {pos_tol} m and {yaw_tol} rad; "
                            f"got {planar:.6g} m and {angle:.6g} rad")
        if title == "straight" and pose[0] < 0.08:
            failures.append(f"{title}: expected at least 0.08 m forward; got {pose}")
        if title == "turn" and pose[2] < 0.12:
            failures.append(f"{title}: expected positive turn of at least 0.12 rad; got {pose}")
        if title == "stopped" and (math.hypot(*pose[:2]) > 0.02 or abs(pose[2]) > 0.05):
            failures.append(f"{title}: expected at most 0.02 m and 0.05 rad after settling; got {pose}")
    if failures:
        raise SystemExit("\n".join(failures))


if __name__ == "__main__":
    main()

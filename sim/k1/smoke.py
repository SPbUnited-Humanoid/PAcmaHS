"""Exercise both NUSim paths with the actual container entrypoint."""
import base64
import json
import math
import subprocess


def run(camera=False):
    args = ["./k1", "--smoke"] + (["--camera"] if camera else [])
    result = subprocess.run(args, check=True, stdout=subprocess.PIPE, timeout=30)
    samples = [json.loads(line) for line in result.stdout.splitlines()]
    assert len(samples) == 50
    for i, sample in enumerate(samples, 1):
        assert sample["ns"] == 20_000_000 * i
        assert len(sample["head_pos"]) == 3 and 0.75 < sample["head_pos"][2] < 1
        assert len(sample["head_quat"]) == 4 and math.isclose(math.hypot(*sample["head_quat"]), 1)
        assert "ball" not in sample and "ground_truth" not in sample
        for key in ("q", "dq", "rpy", "gyro", "acc", "odom"):
            values = sample[key]
            assert len(values) == (22 if key in ("q", "dq") else 3)
            assert all(map(math.isfinite, values))
    assert samples[0]["q"] != samples[-1]["q"]
    assert samples[0]["odom"] == [0, 0, 0]
    assert samples[-1]["odom"] != samples[0]["odom"]
    assert abs(samples[-1]["acc"][2] - 9.81) < 0.5
    assert samples[-1]["q"][3] < -1 and samples[-1]["q"][7] > 1
    frames = [base64.b64decode(s.pop("jpeg"), validate=True) for s in samples if "jpeg" in s]
    assert len(frames) == (5 if camera else 0)
    for frame in frames:
        rgb = subprocess.check_output(["djpeg"], input=frame)
        assert rgb.startswith(b"P6\n544 448\n255\n")
        pixels = rgb.split(b"\n", 3)[-1]
        assert len(pixels) == 544 * 448 * 3 and max(pixels) - min(pixels) > 100
    print(f"1 K1, 1 ball, 2 goals, {len(samples)} samples, {len(frames)} decoded JPEGs")
    return samples


def check_standing_drift():
    result = subprocess.run(["./k1", "--smoke", "--scenario"], timeout=30, check=True,
                            capture_output=True)
    samples = [json.loads(line) for line in result.stdout.splitlines()]
    assert len(samples) == 400 and samples[-1]["ns"] == 8_000_000_000
    stats = json.loads(result.stderr)
    assert stats["base_displacement_m"] < 0.002, f"standing fixture moved: {stats}"
    assert math.isclose(stats["odometry_displacement_m"], math.hypot(*samples[-1]["odom"][:2]))
    assert stats["position_error_m"] < 0.002, (
        f"standing estimate differs from MuJoCo by more than 2 mm: {stats}"
    )
    yaw_error = abs(math.remainder(stats["odom"][2] - stats["pose"][2], math.tau))
    assert yaw_error < 0.002, f"standing estimate differs by more than 2 mrad: {stats}"
    print("Stationary test (0.02 to 8.00 s):", stats)


if __name__ == "__main__":
    assert run() == run(True), "rendering changed the seeded rollout"
    check_standing_drift()
    subprocess.run(["./k1", "--world-test"], check=True, timeout=30)

"""Private simulator adapter for the RoboCup Demo's kRotateHead position request."""
import json
import math


def decode_head(header, body):
    """Return radians in SDK pitch/yaw order; ignore other motion APIs."""
    if type(header) is not dict or type(header.get("api_id")) is not int or header["api_id"] != 2004:
        return None
    try:
        values = json.loads(body)
        if type(values) is not dict or set(values) != {"pitch", "yaw"}:
            return None
        if not all(type(v) in (float, int) and math.isfinite(v) for v in values.values()):
            return None
        return float(values["pitch"]), float(values["yaw"])
    except (TypeError, ValueError, OverflowError):
        return None


def head_message(robot_id, generation, tick, pitch_yaw):
    """Preserve worker ownership and sample lineage independently from Move."""
    pitch, yaw = pitch_yaw
    return {
        "kind": "pacmahs-sim-head-position", "id": robot_id,
        "generation": generation, "tick": tick,
        "pitch": pitch, "yaw": yaw,
    }

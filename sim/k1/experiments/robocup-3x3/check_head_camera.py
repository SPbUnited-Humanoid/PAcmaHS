"""Measure simulated RoboCup API-2004 head/camera behavior, without ROS or hardware."""
import argparse
import base64
import json
import math
import os
from pathlib import Path
import subprocess
import sys

sys.path.insert(0,str(Path(__file__).parent / "harness-rematch"))
from head_protocol import decode_head, head_message


def run(binary, out):
    out.mkdir()
    with (out / "physics.stderr").open("w") as err:
        env = dict(os.environ, EGL_PLATFORM="surfaceless", LIBGL_ALWAYS_SOFTWARE="1", MESA_SHADER_CACHE_DISABLE="true")
        p = subprocess.Popen([str(binary.resolve()), "--demo-match"], cwd=binary.resolve().parent,
                             stdout=subprocess.PIPE, stdin=subprocess.PIPE, stderr=err, text=True, env=env)
        rows = {}
        clips = {"center_hidden_l": 0.8, "look_l": 1.8, "same_yaw_hidden_r": 2.8, "look_r": 3.8}
        def send(obj):
            p.stdin.write(json.dumps(obj)+"\n")
            p.stdin.flush()

        def req(id, **request):
            send({"id":id,"request":request})

        def aim(id,generation,tick,yaw):
            result = decode_head({"api_id":2004},json.dumps({"pitch":.45,"yaw":yaw}))
            send(head_message(id,generation,tick,result))
        initial = None
        final = None
        sent = set()
        try:
            for line in p.stdout:
                d=json.loads(line)
                if d.get("kind") == "pacmahs-sim-ready":
                    req(1,type="setPaused",paused=True)
                    req(2,type="moveBall",x=-1.09,y=1.02)
                    req(3,type="scene3dSnapshot")
                    req(4,type="setPaused",paused=False)
                    continue
                if d.get("kind") == "pacmahs-sim-response":
                    if d.get("error"):
                        raise RuntimeError(d["error"])
                    if d["id"] == 3:
                        initial = d["snapshot"]["robots"][0]
                    if d["id"] == 6:
                        final = d["snapshot"]["robots"][0]
                        break
                    continue
                if d.get("kind") != "demo-sensors" or len(d["robots"]) != 1:
                    continue
                slot = d["robots"][0]
                s=slot["sample"]
                t=s["ns"]/1e9
                tick=d["tick"]
                for seq, action_at, yaw in [(0,.02,0),(1,1.,1.1),(2,3.,-1.1)]:
                    if t>=action_at and seq not in sent:
                        aim(slot["id"],slot["generation"],tick,yaw)
                        sent.add(seq)
                if t>=2.0 and 5 not in sent:
                    req(5,type="moveBall",x=-1.09,y=-1.02)
                    sent.add(5)
                for label, due in clips.items():
                    if "jpeg" in s and abs(t-due)<=.021 and label not in rows:
                        (out / f"{label}.jpg").write_bytes(base64.b64decode(s["jpeg"]))
                        rows[label] = dict(time=t,pitch=s["q"][1],yaw=s["q"][0],head_quaternion=s["head_quat"])
                if t>=4.0 and 6 not in sent:
                    req(6,type="scene3dSnapshot")
                    sent.add(6)
        finally:
            p.stdin.close()
            try:
                code=p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()
                code=p.wait()
            p.stdout.close()
        if code!=0 or not initial or not final or set(rows)!=set(clips):
            raise RuntimeError(f"Incomplete fixture; exit {code}, captured {list(rows)}")
        distance=math.hypot(final["x"]-initial["x"],final["y"]-initial["y"])
        rotation=abs(math.remainder(final["yaw"]-initial["yaw"],2*math.pi))
        assert distance<.15 and rotation<.12,(distance,rotation)
        assert abs(rows["center_hidden_l"]["yaw"]) < .1
        assert .85 < rows["look_l"]["yaw"] < 1.03 and -1.03 < rows["look_r"]["yaw"] < -.85
        assert .25 < rows["look_l"]["pitch"] < .65 and .25 < rows["look_r"]["pitch"] < .65
        report={"frames":rows,"body_displacement_m":distance,"body_yaw_delta_rad":rotation}
        (out / "measurements.json").write_text(json.dumps(report,indent=2)+"\n")
        print(json.dumps(report))
        return report


if __name__=="__main__":
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("binary",type=Path)
    cli.add_argument("out",type=Path)
    args=cli.parse_args()
    run(args.binary,args.out)

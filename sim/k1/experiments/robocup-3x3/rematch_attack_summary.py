"""Proof from the unmodified scene plus isolated agent request acknowledgments."""
from collections import Counter
import json
import math
from pathlib import Path
import sys

def read(path):
    events=[]
    for line in path.read_text().splitlines():
        try: events.append(json.loads(line))
        except ValueError: pass
    return events

d = Path(sys.argv[1])
frames = read(d/"trace.jsonl")
events = read(d/"events.jsonl")
assert len(frames)>=2
assert all(a["matchTime"] < b["matchTime"] for a,b in zip(frames,frames[1:]))
assert all(len(frame["robots"])==6 and all(len(r["links"])==23 and r["mode"]=="active"
          for r in frame["robots"]) for frame in frames)
ids = [r["id"] for r in frames[0]["robots"]]
actors = {id:read(d/f"{id}.jsonl") for id in ids}
last = {id:actor[-1] for id,actor in actors.items() if actor}
recovered = [e for e in events if e["kind"]=="recovery" and e["status"]=="stood"]
assert all(e["brain_requested_ns"]>0 and
           (e["generation"] == e["new_generation"] if e.get("mechanism") == "joint-torques"
            else e["generation"] < e["new_generation"]) and
           e["requested_at"]-e["seen_at"]>=.69 and e["at"]>=e["requested_at"] for e in recovered)
def poses(f): return {r["id"]:r for r in f["robots"]}
initial, final = poses(frames[0]), poses(frames[-1])
traces = {id:[(f["matchTime"],poses(f)[id]) for f in frames] for id in ids}
next_frames=[]
for e in recovered:
    same_generation = [(t, r) for t, r in traces[e["robot"]]
                       if t > e["at"] + .015 and r["generation"] == e["new_generation"]]
    if e.get("mechanism") == "joint-torques":
        sampled = [(t, r) for t, r in same_generation if t <= e["at"] + .75]
        def upright(r):
            _, qx, qy, _ = r["quaternion"]
            return not r["fallen"] and r["position"][2] > .45 and 1 - 2 * (qx*qx + qy*qy) > .8
        next_frames.append(bool(sampled and sampled[-1][0] >= e["at"] + .59
                                and all(upright(r) for _, r in sampled)))
    else:
        next_frames.append(any(not r["fallen"] for t, r in same_generation if t <= e["at"] + .32))
keepers={}
for id in ("blue-3","red-3"):
    sign=-1 if id.startswith("red") else 1
    keepers[id]=dict(x0=initial[id]["x"],x_at_8=next((round(r["x"],3) for t,r in traces[id] if t>=8),None),
                    later_max_behind_line=max(round(-7-sign*r["x"],3) for _,r in traces[id]),
                    max_abs_y=max(round(abs(r["y"]),3) for _,r in traces[id]),
                    x_end=round(final[id]["x"],3),y_end=round(final[id]["y"],3))
    for sample in actors[id]:
        if "brain_pose" in sample and sample["brain_pose"] is not None and 1<=sample["ns"]/1e9<=1.2:
            keepers[id]["early_brain_x_team_local"]=round(sample["brain_pose"][0],3)
            break
falls={}
for id,seq in traces.items():
    falls[id]=sum(b["fallen"] and not a["fallen"] for (_,a),(_,b) in zip(seq,seq[1:]))
attack={}
for team in ("blue","red"):
    goal=team+"-1"
    def distance(frame):
        ball=frame["ball"]
        point=poses(frame)[goal]
        return math.hypot(point["x"]-ball["x"],point["y"]-ball["y"])
    window=[f for f in frames if f["matchTime"]<=3]
    ball0=frames[0]["ball"]
    first_nontrivial_ball_displacement=next((float(f["matchTime"]) for f in window
        if math.hypot(f["ball"]["x"]-ball0["x"],f["ball"]["y"]-ball0["y"])>.1),None)
    decisions=[(round(row["ns"]/1e9,3),row.get("decision")) for row in actors[goal] if
        row["ns"]/1e9<=3 and row.get("decision")]
    attack[goal]=dict(initial_distance_m=round(distance(frames[0]),3),
                      min_first_3_s_m=round(min(map(distance,window)),3),
                      early_decisions=decisions)
out=dict(first=frames[0]["matchTime"],last=frames[-1]["matchTime"],frames=len(frames),
         play_confirmed={id:any(o.get("game")==[[3,0,0]] for o in rows) for id,rows in actors.items()},
         camera_and_vision={id:{"jpeg":last[id]["stats"]["cameras"],"detections":last[id]["detections"]}
                            for id in last},
         all_stacks_closed=len(last)==6 and all(row.get("done") is True for row in last.values()),
         actual_brain_triggered_recoveries=len(recovered),by_player=Counter(e["robot"] for e in recovered),
         recoveries_confirmed_in_next_3d=sum(next_frames),observed_falls=falls,
         final_fallen=[id for id in ids if final[id]["fallen"]],
         rejected_recovery=[e for e in events if e["kind"]=="recovery" and e["status"]=="failed"],
         actual_ball_edits=[e for e in events if e["kind"]=="ball"],
         keepers=keepers, attack=attack, early_ball_displacement_over_10cm_s=first_nontrivial_ball_displacement, max_displacement_m={id:round(max(math.hypot(r["x"]-initial[id]["x"],r["y"]-initial[id]["y"])
                                                         for _,r in traces[id]),3) for id in ids})
print(json.dumps(out,indent=2))

"""Check the emulated referee packet against the exact robot checkout ABI."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from referee import packet

here = Path(__file__).resolve().parent
include = Path(sys.argv[1]) / "checkouts/robocup_demo/src/game_controller/include"
with tempfile.TemporaryDirectory() as temp:
    tmp = Path(temp)
    source = tmp / "layout.cpp"
    source.write_text(r"""
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include "RoboCupGameControlData.h"
int main() {
  using Packet = HlRoboCupGameControlData;
  std::printf("%zu %zu %zu %zu %zu %zu", sizeof(Packet), offsetof(Packet, state),
    offsetof(Packet, secondaryState), offsetof(Packet, secondaryStateInfo),
    offsetof(Packet, teams), sizeof(HlTeamInfo));
}
""")
    subprocess.run([os.environ.get("CXX", "c++"), "-std=c++17", "-I", str(include),
                    str(source), "-o", str(tmp / "layout")], check=True)
    layout = list(map(int, subprocess.check_output([tmp / "layout"], text=True).split()))

size, state, secondary, details, teams, team_stride = layout
for stop in (False, True):
    payload = packet(258, 3, stop, snapshot=True)
    assert len(payload) == size
    assert payload[:6] == b"RGme\x0c\x00"
    assert payload[6] == 2 and payload[state] == 3
    assert payload[secondary] == (4 if stop else 0)
    assert payload[details:details+4] == bytes((66, 0, 0, 0))
    assert payload[teams] == 66 and payload[teams + team_stride] == 67
print(f"Robot Humanoid GameController v12 ABI verified ({size} bytes)")

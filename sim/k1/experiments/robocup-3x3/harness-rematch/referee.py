"""Encode the two RoboCup GameController protocols exercised by the simulator."""
import struct

TEAM = 66

def packet(number, state, free_kick_stop=False, *, snapshot=False):
    if snapshot:
        # The robot checkout uses the Humanoid v12 wire format, not SPL v20.
        header = struct.pack("<4sH12BHHH", b"RGme", 12, number % 256, 3,
                             0, state, 1, TEAM, 4 if free_kick_stop else 0,
                             TEAM, 0, 0, 0, 0, 0, 300, 0)
        teams = b"".join(struct.pack("<4BH", team, color, 0, 0, 0)
                         + bytes(1 + 253 + 12 * 6)
                         for color, team in enumerate((TEAM, TEAM + 1)))
        return header + teams
    # RoboCupGameControlDataV20 from the very same game_controller checkout.
    stopped = int(free_kick_stop)
    set_play = 1 if free_kick_stop else 0  # SET_PLAY_DIRECT_FREE_KICK
    header = struct.pack("<4s10Bhh", b"RGme", 20, number % 256, 5, 0, stopped, 0,
                         state, set_play, 1, TEAM, 300, 0)
    teams = b"".join(struct.pack("<6BHH", team, color, 2, 1, 0, 0, 0, 1000)
                     + bytes(3 * 20) for color, team in enumerate([TEAM, TEAM + 1]))
    assert len(header + teams) == 158, f"GameController: expected 158 bytes; got {len(header + teams)}"
    return header + teams

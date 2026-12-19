"""Isolate optional stock team UDP inside two Docker-owned match networks."""
import asyncio
import fcntl
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import uuid

TEAMS = {"blue": 10066, "red": 10067}


class TeamNetworks:
    def __init__(self):
        match = uuid.uuid4().hex[:12]
        self.names = {team: f"pacmahs-robocup-{match}-{team}" for team in TEAMS}
        self.created = []

    async def open(self):
        for name in self.names.values():
            await docker("network", "create", "--internal", "--driver", "bridge",
                         "--label", "local.pacmahs.purpose=robocup-test", name)
            self.created.append(name)
            network, = json.loads(await docker("network", "inspect", name))
            if network["Internal"] is not True or network["Driver"] != "bridge":
                raise RuntimeError("Team UDP requires an internal bridge")

    async def close(self):
        errors = []
        for name in reversed(self.created):
            try:
                await docker("network", "rm", name)
            except (RuntimeError, TimeoutError) as error:
                errors.append(f"{name}: {error}")
        self.created.clear()
        if errors:
            raise RuntimeError("Team network cleanup was incomplete: " + "; ".join(errors))

    def options(self, actor_id):
        team = actor_id.split("-")[0]
        if team not in self.names:
            return ["--network", "none"]
        return ["--network", self.names[team], "-e", "PACMAHS_SIM_TEAM_UDP=1"]


async def docker(*args):
    proc = await asyncio.create_subprocess_exec(
        "docker", *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=12)
    except TimeoutError:
        if proc.returncode is None:
            proc.kill()
        await proc.wait()
        raise
    if proc.returncode:
        raise RuntimeError(f"Docker network operation failed: {stderr.decode().strip()}")
    return stdout


def brain_environment(team):
    """Validate the namespace before loading the sim-only UDP adapter."""
    active = {name for _, name in socket.if_nameindex()
              if int(Path(f"/sys/class/net/{name}/flags").read_text(), 16) & 1}
    routes = [line.split() for line in Path("/proc/net/route").read_text().splitlines()[1:] if line.strip()]
    env = os.environ.copy()
    if env.get("PACMAHS_SIM_TEAM_UDP") != "1":
        if active != {"lo"} or routes:
            raise RuntimeError("RoboCup actor requires an isolated namespace")
        return env
    # This fixture supports only Docker's directly attached, IPv4-only team bridge.
    # No host/LAN, gateways, default routes, or ROS discovery across players.
    if active != {"lo", "eth0"} or len(routes) != 1:
        raise RuntimeError("Expected one directly attached Docker team network")
    interface, dest, gateway, _, _, _, _, mask, *_ = routes[0]
    if interface != "eth0" or dest == "00000000" or gateway != "00000000" or mask == "00000000":
        raise RuntimeError("RoboCup team network has a gateway or default route")
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        try:
            # UDP connect chooses a route without sending a packet.
            probe.connect(("192.0.2.1", 9))
        except OSError:
            pass
        else:
            raise RuntimeError("RoboCup team network has an external route")
        broadcast = fcntl.ioctl(probe, 0x8919, struct.pack("256s", b"eth0"))[20:24]
        if broadcast in (bytes(4), bytes([255]) * 4):
            raise RuntimeError("Unexpected team subnet broadcast address")
    lib = "/tmp/pacmahs-team-broadcast.so"
    subprocess.run(["cc", "-Wall", "-Wextra", "-Werror", "-fPIC", "-shared",
                    "/h/team_broadcast.c", "-o", lib, "-ldl", "-pthread"], check=True, timeout=30)
    return {**env, "LD_PRELOAD": lib, "PACMAHS_SIM_TEAM_PORT": str(TEAMS[team])}

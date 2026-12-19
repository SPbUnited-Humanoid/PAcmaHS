#!/usr/bin/env python3
"""Read or control an opted-in local PAcmaHS instance (macOS/Linux)."""
import argparse
import json
import os
from pathlib import Path
import socket
import stat
import sys

MAX_REPLY_BYTES = 1024 * 1024


def invoke(directory, operation):
    directory = Path(directory).absolute()
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError("Каталог API должен принадлежать текущему пользователю и иметь права 0700.")
    with os.fdopen(os.open(directory / "pacmahs-api.json", os.O_RDONLY | os.O_NOFOLLOW)) as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
            raise ValueError("Небезопасный файл подключения к API.")
        raw = handle.read(4097)
    if len(raw) > 4096:
        raise ValueError("Файл подключения к API слишком большой.")
    descriptor = json.loads(raw)
    endpoint = directory / "pacmahs.sock"
    if descriptor.get("version") != 1 or descriptor.get("transport") != "unix" or Path(descriptor["socket"]) != endpoint:
        raise ValueError("Неизвестный формат подключения.")
    info = endpoint.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
        raise ValueError("Небезопасный сокет API.")
    request = json.dumps({"version": 1, "token": descriptor["token"], "operation": operation}).encode() + b"\n"
    try:
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(45 if operation["op"] == "sim.stop" else 10)
            connection.connect(str(endpoint))
            connection.sendall(request)
            with connection.makefile("rb") as stream:
                raw = stream.readline(MAX_REPLY_BYTES + 2)
    except TimeoutError:
        raise ValueError("Истекло время ожидания. Обнови состояние, не повторяй команду вслепую.") from None
    if len(raw) > MAX_REPLY_BYTES + 1 or not raw.endswith(b"\n"):
        raise ValueError("Ответ API неполный или слишком большой.")
    return json.loads(raw)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", default=os.environ.get("PACMAHS_AUTOMATION_DIR"))
    sub = parser.add_subparsers(dest="command", required=True)
    for command in ("info", "snapshot", "focus"):
        sub.add_parser(command)
    sub.add_parser("start").add_argument("format", choices=("solo", "duel", "teams"))
    for command in ("match", "stop", "open3d"):
        sub.add_parser(command).add_argument("session")
    action = sub.add_parser("action")
    action.add_argument("session")
    action.add_argument("epoch", type=int)
    actions = action.add_subparsers(dest="action", required=True)
    for command in ("pause", "resume", "step", "resetMatch"):
        actions.add_parser(command)
    actions.add_parser("speed").add_argument("percent", type=int, choices=(25, 50, 100, 150, 200))
    actions.add_parser("preset").add_argument("id", choices=("attack", "defense", "kickoff", "blue-attack"))
    args = parser.parse_args()
    if not args.directory:
        parser.error("укажи --directory или PACMAHS_AUTOMATION_DIR")

    op = f"app.{args.command}" if args.command in ("info", "snapshot", "focus") else f"sim.{args.command}"
    operation = {"op": op}
    if hasattr(args, "session"):
        operation["sessionId"] = args.session
    if args.command == "start":
        operation["format"] = args.format
    if args.command == "action":
        operation["matchEpoch"] = args.epoch
        operation["action"] = {"type": args.action}
        for field in ("percent", "id"):
            if hasattr(args, field):
                operation["action"][field] = getattr(args, field)
    try:
        reply = invoke(args.directory, operation)
    except (OSError, ValueError, KeyError) as error:
        print(f"PAcmaHS API: {error}", file=sys.stderr)
        return 2
    print(json.dumps(reply, indent=2, ensure_ascii=False))
    return 0 if reply.get("ok") is True else 1


if __name__ == "__main__":
    sys.exit(main())

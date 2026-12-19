"""Fixed SSH receiver. Reads only artifact metadata/bytes; never runs a build."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import pwd
import re
import stat
import struct
import sys
import tempfile

MAX_FILES = 8192
MAX_BYTES = 8 * 1024**3
MAX_HEADER = 8 * 1024**2
CHUNK = 65536
LFS = b"version https://git-lfs.github.com/spec/v1"
VERS_KEYS = {"artifactId", "commit", "platform", "buildFingerprint"}
FILE_KEYS = {"path", "size", "sha256", "executable"}
RESERVED = {"CON", "NUL", "PRN", "AUX"} | {
    f"{family}{n}" for family in ("COM", "LPT") for n in range(10)
}


class Rejected(Exception):
    pass


def strict_obj(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise Rejected("artifact")
        result[key] = value
    return result


def read_json(src):
    return json.loads(src, object_pairs_hook=strict_obj)


def is_hex(value, size):
    return isinstance(value, str) and len(value) == size and re.fullmatch(r"[a-f0-9]+", value)


def portable(name):
    if not isinstance(name, str) or not (1 <= len(name) <= 512):
        return False
    return all(
        re.fullmatch(r"[A-Za-z0-9._+\-]{1,100}", part)
        and not part.endswith(".")
        and part.lower() not in {".git", ".ssh", ".env"}
        and part.split(".")[0].upper() not in RESERVED
        for part in name.split("/")
    )


def validate_manifest(m):
    if not isinstance(m, dict) or set(m) != {"version", "files"}:
        raise Rejected("artifact")
    v, files = m["version"], m["files"]
    if (
        not isinstance(v, dict)
        or set(v) != VERS_KEYS
        or v["platform"] != "k1"
        or not is_hex(v["artifactId"], 64)
        or not is_hex(v["commit"], 40)
        or not is_hex(v["buildFingerprint"], 64)
        or not isinstance(files, list)
        or not (0 < len(files) <= MAX_FILES)
    ):
        raise Rejected("artifact")
    digest = hashlib.sha256()
    for part in ("PAcmaHS RoboCup artifact v1", v["commit"], v["platform"], v["buildFingerprint"]):
        digest.update(part.encode("ascii") + b"\0")
    previous, names, directory_names, total = "", set(), {}, 0
    for f in files:
        if (
            not isinstance(f, dict)
            or set(f) != FILE_KEYS
            or not portable(f["path"])
            or f["path"] <= previous
            or not is_hex(f["sha256"], 64)
            or type(f["size"]) is not int
            or not (0 <= f["size"] <= MAX_BYTES)
            or type(f["executable"]) is not bool
        ):
            raise Rejected("artifact")
        previous = f["path"]
        folded = previous.lower()
        total += f["size"]
        if folded in names or total > MAX_BYTES:
            raise Rejected("artifact")
        names.add(folded)
        for i, c in enumerate(previous):
            if c == "/":
                prefix = previous[:i]
                if directory_names.setdefault(prefix.lower(), prefix) != prefix:
                    raise Rejected("artifact")
        digest.update(previous.encode("ascii") + b"\0")
        digest.update(struct.pack(">Q", f["size"]))
        digest.update(f["sha256"].encode("ascii") + bytes([f["executable"]]))
    for name in names:
        if any(name[:i] in names for i, c in enumerate(name) if c == "/"):
            raise Rejected("artifact")
    if v["artifactId"] != digest.hexdigest():
        raise Rejected("artifact")


def real_directory(path, *, create=False):
    if create:
        try:
            path.mkdir(mode=0o700)
        except FileExistsError:
            pass
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise Rejected("io")


def real_open(path, flags=os.O_RDONLY, mode=0o600):
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, mode)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise Rejected("io")
    return fd


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read_small(path, limit):
    with os.fdopen(real_open(path), "rb") as file:
        data = file.read(limit + 1)
    if len(data) > limit:
        raise Rejected("artifact")
    return read_json(data)


def write_json(path, value):
    with os.fdopen(real_open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL), "wb") as file:
        file.write(json.dumps(value, separators=(",", ":"), ensure_ascii=True).encode("ascii"))
        file.flush()
        os.fsync(file.fileno())


def current_state(root):
    try:
        state = read_small(root / "active.json", 2048)
    except FileNotFoundError:
        return {"current": None, "previous": None}
    if not isinstance(state, dict) or set(state) != {"current", "previous"}:
        raise Rejected("io")
    for v in state.values():
        if v is not None and (
            not isinstance(v, dict) or set(v) != VERS_KEYS or v["platform"] != "k1"
            or not is_hex(v["artifactId"], 64) or not is_hex(v["commit"], 40)
            or not is_hex(v["buildFingerprint"], 64)
        ):
            raise Rejected("io")
    if state["previous"] is not None and state["current"] == state["previous"]:
        raise Rejected("io")
    return state


def activate(root, state):
    with tempfile.TemporaryDirectory(prefix="pointer-", dir=root) as folder:
        path = Path(folder) / "active.json"
        write_json(path, state)
        path.replace(root / "active.json")
        sync_dir(root)


def copy_verified(src, out, item):
    digest = hashlib.sha256()
    remaining = item["size"]
    first = True
    while remaining:
        data = src.read(min(CHUNK, remaining))
        if not data or (first and data.startswith(LFS)):
            raise Rejected("artifact")
        first = False
        remaining -= len(data)
        digest.update(data)
        if out is not None:
            out.write(data)
    if digest.hexdigest() != item["sha256"]:
        raise Rejected("artifact")


def verify_dir(path, version):
    real_directory(path)
    manifest = read_small(path / "manifest.json", MAX_HEADER)
    validate_manifest(manifest)
    if manifest["version"] != version:
        raise Rejected("artifact")
    payload = path / "payload"
    real_directory(payload)
    expected = {f["path"]: f for f in manifest["files"]}
    for folder, dirs, filenames in os.walk(payload, followlinks=False):
        for d in dirs:
            real_directory(Path(folder) / d)
        for name in filenames:
            p = Path(folder) / name
            item = expected.pop(p.relative_to(payload).as_posix(), None)
            if item is None:
                raise Rejected("artifact")
            with os.fdopen(real_open(p), "rb") as data:
                m = os.fstat(data.fileno())
                if m.st_size != item["size"] or bool(m.st_mode & 0o111) != item["executable"]:
                    raise Rejected("artifact")
                copy_verified(data, None, item)
    if expected:
        raise Rejected("artifact")


def send(obj):
    print(json.dumps(obj, separators=(",", ":"), ensure_ascii=True), flush=True)


def install(root, state, m, source):
    validate_manifest(m)
    send({"ready": True})
    versions_path = root / "versions"
    real_directory(versions_path, create=True)
    version = m["version"]
    destination = versions_path / version["artifactId"]
    with tempfile.TemporaryDirectory(prefix="staging-", dir=root) as folder:
        stage = Path(folder)
        payload = stage / "payload"
        payload.mkdir(mode=0o700)
        for item in m["files"]:
            p = payload / item["path"]
            p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with os.fdopen(real_open(p, os.O_CREAT | os.O_EXCL | os.O_WRONLY), "wb") as out:
                copy_verified(source, out, item)
                os.fchmod(out.fileno(), 0o755 if item["executable"] else 0o644)
                out.flush()
                os.fsync(out.fileno())
        if source.read(1):
            raise Rejected("artifact")
        write_json(stage / "manifest.json", m)
        verify_dir(stage, version)
        if os.path.lexists(destination):
            verify_dir(destination, version)
        else:
            for current, _, _ in os.walk(stage, topdown=False, followlinks=False):
                sync_dir(Path(current))
            stage.rename(destination)
            sync_dir(versions_path)
    if state["current"] != version:
        state = {"current": version, "previous": state["current"]}
        activate(root, state)
    return state


def main(root):
    stream = sys.stdin.buffer
    try:
        raw = stream.readline(MAX_HEADER + 1)
        if not raw.endswith(b"\n") or len(raw) > MAX_HEADER:
            raise Rejected("artifact")
        request = read_json(raw)
        if not isinstance(request, dict):
            raise Rejected("artifact")
        op = request.get("op")
        if op == "status":
            if set(request) != {"op"}:
                raise Rejected("artifact")
            if not os.path.lexists(root):
                send({"state": {"current": None, "previous": None}})
                return
        elif op in ("install", "rollback"):
            if set(request) != ({"op", "expected", "manifest"} if op == "install" else {"op", "expected"}):
                raise Rejected("artifact")
            expected = request["expected"]
            if expected is not None and not is_hex(expected, 64):
                raise Rejected("artifact")
            if op == "rollback" and expected is None:
                raise Rejected("artifact")
        else:
            raise Rejected("artifact")

        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        for parent in reversed(root.parents):
            if parent == Path(root.anchor):
                continue
            if parent.is_relative_to(home) and not os.path.lexists(parent):
                real_directory(parent, create=True)
            else:
                real_directory(parent)
        real_directory(root, create=op == "install")
        with os.fdopen(real_open(root / "lock", os.O_RDWR | os.O_CREAT), "wb") as lock:
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Rejected("busy")
            state = current_state(root)
            if op != "status" and (state["current"] or {}).get("artifactId") != expected:
                raise Rejected("stale")
            if op == "install":
                state = install(root, state, request["manifest"], stream)
            elif op == "rollback":
                previous = state["previous"]
                if previous is None:
                    raise Rejected("no_previous")
                real_directory(root / "versions")
                verify_dir(root / "versions" / previous["artifactId"], previous)
                state = {"current": previous, "previous": state["current"]}
                activate(root, state)
            send({"state": state})
    except (OSError, ValueError, UnicodeError, RecursionError) as err:
        send({"error": "artifact" if isinstance(err, (ValueError, RecursionError)) else "io"})
    except Rejected as err:
        send({"error": str(err)})


if __name__ == "__main__":
    if platform.system() != "Linux" or platform.machine() != "aarch64":
        send({"error": "platform"})
    else:
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        main(home / ".local" / "share" / "pacmahs" / "robocup-demo")

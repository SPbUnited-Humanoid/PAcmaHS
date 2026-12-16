"""PAcmaHS audio library: private loopback NDJSON, intended for a verified SSH tunnel."""
import base64
import binascii
import json
import math
import os
from pathlib import Path
import re
import signal
import socketserver
import subprocess
import tempfile
import threading
import time
import unicodedata
import uuid

MAX_UPLOAD = 12 * 1024 * 1024
MAX_LINE = 4 * ((MAX_UPLOAD + 2) // 3) + 4096
MAX_LIBRARY = 256 * 1024 * 1024
MAX_TRACKS = 256
FORMATS = {".mp3": "mp3", ".wav": "wav", ".ogg": "ogg", ".flac": "flac"}
TRACK_ID = re.compile(r"[0-9a-f]{32}")


def validate_name(name):
    if (not isinstance(name, str) or not name.strip() or len(name.encode("utf-8")) > 240
            or name in (".", "..") or any(c in "/\\" or unicodedata.category(c).startswith("C")
                                          for c in name)):
        raise ValueError("Invalid audio file name")
    return name.strip()


class Library:
    def __init__(self, path):
        self.path = Path(path)
        self.path.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.path.is_symlink() or self.path.stat().st_uid != os.getuid():
            raise RuntimeError("Audio library is not owned by the service user")
        self.path.chmod(0o700)
        self.index = self.path / "library.json"
        if self.index.is_symlink():
            raise RuntimeError("Invalid audio library index")
        self.tracks = json.loads(self.index.read_text()) if self.index.exists() else {}
        for track_id, track in self.tracks.items():
            if not TRACK_ID.fullmatch(track_id) or track["format"] not in FORMATS.values():
                raise RuntimeError("Invalid persisted audio metadata")
            validate_name(track["name"])
            self.file(track_id)
        # Reclaim only service-owned filenames orphaned by a process or power loss.
        for file in self.path.glob("*.audio"):
            if TRACK_ID.fullmatch(file.stem) and file.stem not in self.tracks:
                file.unlink()
        for file in self.path.glob(".stage-*"):
            if file.is_file() and not file.is_symlink():
                file.unlink()
        self.player = None
        self.playing = None

    def file(self, track_id):
        file = self.path / (track_id + ".audio")
        if file.is_symlink() or not file.is_file():
            raise ValueError("Audio file is unavailable")
        return file

    def atomic_index(self, tracks):
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8",
                                         dir=self.path, prefix=".stage-", delete=False) as handle:
            name = Path(handle.name)
            try:
                json.dump(tracks, handle, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
                os.replace(name, self.index)
                self.tracks = tracks
            finally:
                name.unlink(missing_ok=True)

    def upload(self, name, encoded):
        name = validate_name(name)
        fmt = FORMATS.get(Path(name).suffix.lower())
        if fmt is None:
            raise ValueError("Supported audio: MP3, WAV, Ogg, FLAC")
        if not isinstance(encoded, str) or len(encoded) > 4 * ((MAX_UPLOAD + 2) // 3):
            raise ValueError("File exceeds the 12 MiB limit")
        try:
            raw = base64.b64decode(encoded, validate=True)
        except (binascii.Error, ValueError):
            raise ValueError("Invalid audio bytes") from None
        if not raw or len(raw) > MAX_UPLOAD:
            raise ValueError("Empty file or file exceeds the 12 MiB limit")
        if (len(self.tracks) >= MAX_TRACKS or
                len(raw) + sum(t["size"] for t in self.tracks.values()) > MAX_LIBRARY):
            raise ValueError("Audio library is full")
        track_id = uuid.uuid4().hex
        final = self.path / (track_id + ".audio")
        with tempfile.NamedTemporaryFile(dir=self.path, prefix=".stage-", delete=False) as handle:
            staging = Path(handle.name)
            try:
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
                # A forced audio-only demuxer avoids playlist and cross-file parsing.
                probe = subprocess.run(
                    ["ffprobe", "-v", "error", "-protocol_whitelist", "file",
                     "-f", fmt, "-select_streams", "a", "-show_entries", "stream=codec_type:format=duration",
                     "-of", "json", str(staging)],
                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    timeout=8, check=True,
                )
                info = json.loads(probe.stdout)
                seconds = float(info["format"]["duration"])
                if (not info["streams"] or any(s["codec_type"] != "audio" for s in info["streams"])
                        or not math.isfinite(seconds) or not 0 < seconds <= 3600):
                    raise ValueError("Unsupported or invalid audio")
                os.replace(staging, final)
                try:
                    self.atomic_index({**self.tracks, track_id: {
                        "name": name, "durationMs": max(1, round(seconds * 1000)),
                        "format": fmt, "size": len(raw),
                    }})
                except Exception:
                    final.unlink(missing_ok=True)
                    raise
            except FileNotFoundError:
                raise ValueError("ffprobe is not installed on the robot") from None
            except (subprocess.SubprocessError, KeyError, TypeError):
                raise ValueError("Unsupported or invalid audio") from None
            finally:
                staging.unlink(missing_ok=True)

    def stop(self):
        if self.player is not None:
            if self.player.poll() is None:
                self.player.terminate()
                try:
                    self.player.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    self.player.kill()
                    self.player.wait(timeout=1)
            self.player = self.playing = None

    def request(self, req):
        if not isinstance(req, dict):
            raise ValueError("Invalid audio request")
        operation = req.get("type")
        if operation == "upload":
            self.upload(req.get("name"), req.get("data"))
        elif operation in ("play", "delete"):
            track_id = req.get("id")
            if not isinstance(track_id, str) or not TRACK_ID.fullmatch(track_id) or track_id not in self.tracks:
                raise ValueError("Unknown audio track")
            file = self.file(track_id)
            if operation == "play":
                self.stop()
                try:
                    self.player = subprocess.Popen(
                        ["ffplay", "-v", "error", "-protocol_whitelist", "file",
                         "-f", self.tracks[track_id]["format"], "-autoexit", "-nodisp", "-vn",
                         str(file)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                except FileNotFoundError:
                    raise ValueError("ffplay is not installed on the robot") from None
                self.playing = track_id
            else:
                if self.playing == track_id:
                    self.stop()
                self.atomic_index({k: v for k, v in self.tracks.items() if k != track_id})
                file.unlink(missing_ok=True)
        elif operation == "stop":
            self.stop()
        elif operation != "list":
            raise ValueError("Unknown audio command")
        if self.player is not None and self.player.poll() is not None:
            self.stop()
        return {"ok": True, "tracks": [
            {"id": k, "name": t["name"], "durationMs": t["durationMs"]}
            for k, t in self.tracks.items()
        ], "playingId": self.playing}


class Handler(socketserver.StreamRequestHandler):
    def receive(self):
        deadline = time.monotonic() + 16
        frame = bytearray()
        while len(frame) <= MAX_LINE:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Audio request expired")
            self.connection.settimeout(min(remaining, 8))
            chunk = self.connection.recv(min(MAX_LINE + 1 - len(frame), 65536))
            if not chunk:
                break
            before, delimiter, after = chunk.partition(b"\n")
            frame.extend(before)
            if delimiter:
                if after or len(frame) >= MAX_LINE:
                    break
                return frame
        raise ValueError("Invalid or oversized audio request")

    def handle(self):
        try:
            result = self.server.library.request(json.loads(self.receive().decode("utf-8")))
        except (ValueError, RecursionError) as error:
            message = str(error)[:250] if isinstance(error, ValueError) and type(error) is ValueError else "Invalid audio request"
            result = {"ok": False, "error": message}
        except OSError:
            result = {"ok": False, "error": "Audio service I/O error"}
        try:
            self.wfile.write(json.dumps(result, ensure_ascii=True).encode("utf-8") + b"\n")
        except OSError:
            pass


class Server(socketserver.TCPServer):
    allow_reuse_address = True

    def __init__(self, library, port=6767):
        self.library = library
        super().__init__(("127.0.0.1", port), Handler)


def main():
    os.umask(0o077)
    library = Library(Path.home() / ".local/share/pacmahs-k1-audio/library")
    with Server(library) as server:
        def terminate(_signal, _frame):
            threading.Thread(target=server.shutdown, daemon=True).start()

        signal.signal(signal.SIGTERM, terminate)
        try:
            server.serve_forever()
        finally:
            library.stop()


if __name__ == "__main__":
    main()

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
import sys
import tempfile
import threading
import time
import unicodedata
import uuid

MAX_UPLOAD = 12 * 1024 * 1024
MAX_LINE = 4 * ((MAX_UPLOAD + 2) // 3) + 4096
MAX_LIBRARY = 256 * 1024 * 1024
MAX_TRACKS = 256
MAX_CHUNK = 256 * 1024
UPLOAD_TTL = 60
FORMATS = {".mp3": "mp3", ".wav": "wav", ".ogg": "ogg", ".flac": "flac"}
TRACK_ID = re.compile(r"[0-9a-f]{32}")


def validate_name(name):
    if (not isinstance(name, str) or not name.strip() or len(name.encode("utf-8")) > 240
            or name in (".", "..") or any(c in "/\\" or unicodedata.category(c).startswith("C")
                                          for c in name)):
        raise ValueError("Invalid audio file name")
    return name.strip()


def play_pcm(path, fmt, start, duration, volume):
    # This subprocess owns one PulseAudio stream. No system mixer or other
    # program's sink input is touched. Only this process group is stoppable.
    import array
    import ctypes as c

    pulse = c.CDLL("libpulse-simple.so.0")

    class Spec(c.Structure):
        _fields_ = [("format", c.c_int), ("rate", c.c_uint32), ("channels", c.c_uint8)]

    class Buffer(c.Structure):
        _fields_ = [(name, c.c_uint32) for name in
                    ("maxlength", "tlength", "prebuf", "minreq", "fragsize")]

    pulse.pa_simple_new.argtypes = [c.c_char_p, c.c_char_p, c.c_int, c.c_char_p,
                                    c.c_char_p, c.POINTER(Spec), c.c_void_p,
                                    c.POINTER(Buffer), c.POINTER(c.c_int)]
    pulse.pa_simple_new.restype = c.c_void_p
    pulse.pa_simple_free.argtypes = [c.c_void_p]
    pulse.pa_simple_write.argtypes = [c.c_void_p, c.c_void_p, c.c_size_t, c.POINTER(c.c_int)]
    pulse.pa_simple_get_latency.argtypes = [c.c_void_p, c.POINTER(c.c_int)]
    pulse.pa_simple_get_latency.restype = c.c_uint64
    pulse.pa_simple_drain.argtypes = [c.c_void_p, c.POINTER(c.c_int)]
    error = c.c_int()
    rate = 48000
    bytes_per_ms = rate * 4 // 1000
    attr = Buffer(0xffffffff, bytes_per_ms * 100, 0xffffffff, bytes_per_ms * 20, 0xffffffff)
    stream = pulse.pa_simple_new(None, b"PAcmaHS", 1, None, b"K1 sound library",
                                 c.byref(Spec(3, rate, 2)), None, c.byref(attr), c.byref(error))
    if not stream:
        raise RuntimeError("PulseAudio stream unavailable")
    decoder = None
    try:
        decoder = subprocess.Popen(
            ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file",
             "-f", fmt, "-ss", f"{start / 1000:.3f}", "-i", path, "-map", "0:a:0",
             "-t", f"{max(1, duration - start) / 1000:.3f}", "-vn", "-f", "s16le",
             "-ar", str(rate), "-ac", "2", "pipe:1"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        with decoder.stdout:
            def commands():
                nonlocal volume
                for line in sys.stdin:
                    if line.strip().isdigit():
                        volume = min(100, int(line))

            threading.Thread(target=commands, daemon=True).start()
            count, position = 0, start
            while raw := decoder.stdout.read(bytes_per_ms * 20):
                samples = array.array("h")
                samples.frombytes(raw)
                gain = volume
                if gain != 100:
                    samples = array.array("h", (round(sample * gain / 100) for sample in samples))
                pcm = samples.tobytes()
                if pulse.pa_simple_write(stream, pcm, len(pcm), c.byref(error)) < 0:
                    raise RuntimeError("PulseAudio playback failed")
                count += len(raw)
                latency = pulse.pa_simple_get_latency(stream, c.byref(error))
                if latency != 0xffffffffffffffff:
                    position = max(position, start + count // bytes_per_ms - latency // 1000)
                print(min(duration, position), flush=True)
            if decoder.wait() != 0:
                raise RuntimeError("Could not decode audio")
            pulse.pa_simple_drain(stream, c.byref(error))
    finally:
        try:
            if decoder is not None and decoder.poll() is None:
                decoder.terminate()
                try:
                    decoder.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    decoder.kill()
                    decoder.wait(timeout=1)
        finally:
            pulse.pa_simple_free(stream)


class Player:
    def __init__(self, path, fmt, start, duration, volume):
        self.position = start
        self.ready = threading.Event()
        self.process = subprocess.Popen(
            [sys.executable, __file__, "--player", str(path), fmt, str(start),
             str(duration), str(volume)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, start_new_session=True,
        )
        threading.Thread(target=self.read, daemon=True).start()
        if not self.ready.wait(3):
            self.stop()
            raise ValueError("Could not start the robot audio output")

    def read(self):
        for line in self.process.stdout:
            if line.strip().isdigit():
                self.position = int(line)
                self.ready.set()
        self.process.stdout.close()

    def set_volume(self, value):
        try:
            self.process.stdin.write(str(value) + "\n")
            self.process.stdin.flush()
        except (BrokenPipeError, OSError):
            pass

    def stop(self):
        if self.process.poll() is None:
            try:
                os.killpg(self.process.pid, signal.SIGTERM)
                self.process.wait(timeout=1)
            except ProcessLookupError:
                pass
            except subprocess.TimeoutExpired:
                os.killpg(self.process.pid, signal.SIGKILL)
                self.process.wait(timeout=1)
        try:
            self.process.stdin.close()
        except OSError:
            pass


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
        self.volume = 50
        self.pending = {}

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

    def audio_format(self, name):
        fmt = FORMATS.get(Path(name).suffix.lower())
        if fmt is None:
            raise ValueError("Supported audio: MP3, WAV, Ogg, FLAC")
        return fmt

    def decode(self, encoded, maximum):
        if not isinstance(encoded, str) or len(encoded) > 4 * ((maximum + 2) // 3):
            raise ValueError("Audio bytes exceed the limit")
        try:
            raw = base64.b64decode(encoded, validate=True)
        except (binascii.Error, ValueError):
            raise ValueError("Invalid audio bytes") from None
        if not raw or len(raw) > maximum:
            raise ValueError("Empty file or audio bytes exceed the limit")
        return raw

    def check_capacity(self, size):
        if type(size) is not int or not 1 <= size <= MAX_UPLOAD:
            raise ValueError("File exceeds the 12 MiB limit")
        if (len(self.tracks) + len(self.pending) >= MAX_TRACKS or size +
                sum(t["size"] for t in self.tracks.values()) +
                sum(t["size"] for t in self.pending.values()) > MAX_LIBRARY):
            raise ValueError("Audio library is full")

    def finish_upload(self, staging, name, size):
        fmt = self.audio_format(name)
        track_id = uuid.uuid4().hex
        final = self.path / (track_id + ".audio")
        try:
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
                    "format": fmt, "size": size,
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

    def upload(self, name, encoded):
        name = validate_name(name)
        self.audio_format(name)
        raw = self.decode(encoded, MAX_UPLOAD)
        self.check_capacity(len(raw))
        with tempfile.NamedTemporaryFile(dir=self.path, prefix=".stage-", delete=False) as handle:
            stage = Path(handle.name)
            try:
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
                self.finish_upload(stage, name, len(raw))
            finally:
                stage.unlink(missing_ok=True)

    def reap_uploads(self):
        now = time.monotonic()
        for upload_id, pending in list(self.pending.items()):
            if now - pending["updated"] > UPLOAD_TTL:
                pending["path"].unlink(missing_ok=True)
                self.pending.pop(upload_id)

    def upload_part(self, action, req):
        if action == "begin":
            name = validate_name(req.get("name"))
            self.audio_format(name)
            size = req.get("size")
            self.check_capacity(size)
            if len(self.pending) >= 4:
                raise ValueError("Too many pending uploads")
            upload_id = uuid.uuid4().hex
            with tempfile.NamedTemporaryFile(dir=self.path, prefix=".stage-", delete=False) as handle:
                self.pending[upload_id] = dict(path=Path(handle.name), size=size, name=name,
                                               received=0, updated=time.monotonic())
        else:
            upload_id = req.get("uploadId")
        if not isinstance(upload_id, str) or upload_id not in self.pending:
            raise ValueError("Unknown upload")
        part = self.pending[upload_id]
        if action == "chunk":
            offset = req.get("offset")
            if type(offset) is not int or offset != part["received"]:
                raise ValueError("Unexpected upload offset")
            raw = self.decode(req.get("data"), MAX_CHUNK)
            if offset + len(raw) > part["size"]:
                raise ValueError("Audio bytes exceed the declared size")
            with part["path"].open("ab") as handle:
                handle.write(raw)
            part["received"] += len(raw)
            part["updated"] = time.monotonic()
        elif action == "finish":
            if part["received"] != part["size"]:
                raise ValueError("Audio upload is incomplete")
            self.pending.pop(upload_id)
            with part["path"].open("rb") as handle:
                os.fsync(handle.fileno())
            self.finish_upload(part["path"], part["name"], part["size"])
        elif action == "abort":
            self.pending.pop(upload_id)
            part["path"].unlink(missing_ok=True)
        return dict(uploadId=upload_id, received=part["received"], total=part["size"])

    def stop(self):
        if self.player is not None:
            self.player.stop()
            self.player = self.playing = None

    def play(self, track_id, start=0):
        file = self.file(track_id)
        track = self.tracks[track_id]
        self.stop()
        self.player = Player(file, track["format"], start, track["durationMs"], self.volume)
        self.playing = track_id

    def request(self, req):
        if not isinstance(req, dict):
            raise ValueError("Invalid audio request")
        operation = req.get("type")
        if not isinstance(operation, str):
            raise ValueError("Invalid audio request")
        self.reap_uploads()
        if self.player is not None and self.player.process.poll() is not None:
            self.stop()
        ack = {}
        aliases = {"uploadBegin": "begin", "uploadChunk": "chunk",
                   "uploadFinish": "finish", "uploadAbort": "abort"}
        part = aliases.get(operation)
        if part in ("begin", "chunk", "finish", "abort"):
            ack = self.upload_part(part, req)
        elif operation == "upload":
            self.upload(req.get("name"), req.get("data"))
        elif operation in ("play", "delete"):
            track_id = req.get("id")
            if not isinstance(track_id, str) or not TRACK_ID.fullmatch(track_id) or track_id not in self.tracks:
                raise ValueError("Unknown audio track")
            if operation == "play":
                self.play(track_id)
            else:
                file = self.file(track_id)
                if self.playing == track_id:
                    self.stop()
                self.atomic_index({k: v for k, v in self.tracks.items() if k != track_id})
                file.unlink(missing_ok=True)
        elif operation == "volume":
            volume = req.get("volume")
            if type(volume) is not int or not 0 <= volume <= 100:
                raise ValueError("Volume must be between 0 and 100")
            self.volume = volume
            if self.player is not None:
                self.player.set_volume(volume)
        elif operation == "stop":
            self.stop()
        elif operation not in ("list", "status"):
            raise ValueError("Unknown audio command")
        playback = None if self.player is None else {
            "id": self.playing, "positionMs": self.player.position,
            "durationMs": self.tracks[self.playing]["durationMs"],
        }
        result = dict(ok=True, version=2, volume=self.volume, playingId=self.playing, playback=playback, **ack)
        if operation != "status":
            result["tracks"] = [
                {"id": k, "name": t["name"], "durationMs": t["durationMs"]}
                for k, t in self.tracks.items()
            ]
        return result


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

    def service_actions(self):
        self.library.reap_uploads()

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
            for part in library.pending.values():
                part["path"].unlink(missing_ok=True)


if __name__ == "__main__":
    if len(sys.argv) == 7 and sys.argv[1] == "--player":
        _, _, path, fmt, start, duration, volume = sys.argv
        play_pcm(path, fmt, int(start), int(duration), int(volume))
    else:
        main()

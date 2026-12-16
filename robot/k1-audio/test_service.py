import base64
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import shutil
import socket
import struct
import tempfile
import threading
import unittest
from unittest.mock import patch
import wave

from service import Library, Server, play_pcm


def wav_bytes():
    buf = io.BytesIO()
    with wave.open(buf, "wb") as file:
        file.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        file.writeframes(bytes(16000))
    return base64.b64encode(buf.getvalue()).decode()


class SocketTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "library"
        self.library = Library(self.root)
        self.server = Server(self.library, 0)
        self.address = self.server.server_address
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.library.stop)
        worker = threading.Thread(target=self.server.serve_forever)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(self.server.shutdown)

    def call(self, kind, **args):
        return self.send(json.dumps(dict(type=kind, **args)).encode() + b"\n")

    def send(self, raw):
        with socket.create_connection(self.address, timeout=2) as conn:
            conn.sendall(raw)
            conn.shutdown(socket.SHUT_WR)
            with conn.makefile("rb") as stream:
                return json.loads(stream.readline())

    @unittest.skipUnless(shutil.which("ffprobe"), "requires ffprobe")
    def test_library_lifecycle(self):
        self.assertEqual(self.address[0], "127.0.0.1")
        self.assertEqual(self.call("list"), dict(ok=True, version=2, volume=50, tracks=[], playingId=None, playback=None))
        result = self.call("upload", name="Тест.wav", data=wav_bytes())
        self.assertTrue(result["ok"], result)
        track, = result["tracks"]
        self.assertEqual(track["name"], "Тест.wav")
        self.assertEqual(track["durationMs"], 1000)
        self.assertEqual(Library(self.root).request(dict(type="list")), result)
        with patch("service.Player") as launch:
            player = launch.return_value
            player.process.poll.return_value = None
            player.position = 395
            self.assertEqual(self.call("play", id=track["id"])["playingId"], track["id"])
            self.assertEqual(launch.call_args.args[1:], ("wav", 0, 1000, 50))
            status = self.call("status")
            self.assertNotIn("tracks", status)
            self.assertEqual(status["playback"], dict(id=track["id"], positionMs=395, durationMs=1000))
            self.assertEqual(self.call("volume", volume=27)["volume"], 27)
            player.set_volume.assert_called_once_with(27)
            self.assertFalse(self.call("volume", volume=True)["ok"])
            self.assertEqual(self.call("stop")["playingId"], None)
            player.stop.assert_called_once()
            self.assertEqual(self.call("delete", id=track["id"])["tracks"], [])
        self.assertEqual(list(self.root.glob("*.audio")), [])

    def test_rejects_malformed_requests(self):
        for raw in (b"\xff\n", b"[]\n", b'{"type":"list"}', b'{no}\n'):
            self.assertFalse(self.send(raw)["ok"])
        self.assertFalse(self.call("upload", name="../x.wav", data=wav_bytes())["ok"])
        self.assertFalse(self.call("upload", name="x.wav", data="@")["ok"])
        self.assertFalse(self.call("delete", id="../library.json")["ok"])
        self.assertFalse(self.call("play", id="a" * 32)["ok"])
        self.assertEqual(self.call("list")["tracks"], [])

    @unittest.skipUnless(shutil.which("ffprobe"), "requires ffprobe")
    def test_rejects_invalid_audio_and_quota(self):
        self.assertFalse(self.call("upload", name="fake.wav", data="eHl6")["ok"])
        with patch("service.MAX_LIBRARY", 1):
            self.assertFalse(self.call("upload", name="valid.wav", data=wav_bytes())["ok"])
        self.assertEqual(list(self.root.glob(".stage-*")), [])
        self.assertEqual(self.call("list")["tracks"], [])

    @unittest.skipUnless(shutil.which("ffprobe"), "requires ffprobe")
    def test_chunk_upload_offsets_finish_and_abort(self):
        raw = base64.b64decode(wav_bytes())
        begin = self.call("uploadBegin", name="chunked.wav", size=len(raw))
        upload_id = begin["uploadId"]
        self.assertEqual((begin["received"], begin["total"]), (0, len(raw)))
        self.assertFalse(self.call("uploadFinish", uploadId=upload_id)["ok"])
        self.assertFalse(self.call("uploadChunk", uploadId=upload_id, offset=1, data="eA==")["ok"])
        for start, end in [(0, 5), (5, len(raw))]:
            ack = self.call("uploadChunk", uploadId=upload_id, offset=start,
                            data=base64.b64encode(raw[start:end]).decode())
            self.assertEqual(ack["received"], end)
        result = self.call("uploadFinish", uploadId=upload_id)
        self.assertEqual(result["received"], len(raw))
        self.assertEqual(result["tracks"][0]["durationMs"], 1000)
        self.assertFalse(self.call("uploadFinish", uploadId=upload_id)["ok"])
        begin = self.call("uploadBegin", name="abort.wav", size=1)
        self.assertTrue(self.call("uploadAbort", uploadId=begin["uploadId"])["ok"])
        self.assertEqual(list(self.root.glob(".stage-*")), [])

    def test_expired_upload_is_removed(self):
        self.assertTrue(self.call("uploadBegin", name="old.wav", size=1)["ok"])
        with patch("service.time.monotonic", return_value=10**12):
            self.assertTrue(self.call("status")["ok"])
        self.assertEqual(list(self.root.glob(".stage-*")), [])

    @unittest.skipUnless(shutil.which("ffmpeg"), "requires ffmpeg")
    def test_ffmpeg_pcm_applies_gain_and_reports_media_position(self):
        path = self.root / "sample.wav"
        with wave.open(str(path), "wb") as file:
            file.setparams((2, 2, 48000, 0, "NONE", "not compressed"))
            file.writeframes(struct.pack("<hh", 4000, -4000) * 4800)
        output = io.StringIO()
        with patch("ctypes.CDLL") as load, patch("sys.stdin", io.StringIO()), redirect_stdout(output):
            pulse = load.return_value
            pulse.pa_simple_new.return_value = 1
            pulse.pa_simple_write.return_value = 0
            pulse.pa_simple_get_latency.return_value = 5000
            play_pcm(str(path), "wav", 0, 100, 25)
            blocks = pulse.pa_simple_write.call_args_list
            self.assertTrue(blocks)
            self.assertEqual(struct.unpack_from("<hh", blocks[0].args[1]), (1000, -1000))
            pulse.pa_simple_free.assert_called_once_with(1)
        positions = [int(value) for value in output.getvalue().splitlines()]
        self.assertEqual(positions, sorted(positions))
        self.assertEqual(positions[-1], 95)


if __name__ == "__main__":
    unittest.main()

import base64
import io
import json
from pathlib import Path
import shutil
import socket
import tempfile
import threading
import unittest
from unittest.mock import patch
import wave

from service import Library, Server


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
        self.assertEqual(self.call("list"), dict(ok=True, tracks=[], playingId=None))
        result = self.call("upload", name="Тест.wav", data=wav_bytes())
        self.assertTrue(result["ok"], result)
        track, = result["tracks"]
        self.assertEqual(track["name"], "Тест.wav")
        self.assertEqual(track["durationMs"], 1000)
        self.assertEqual(Library(self.root).request(dict(type="list")), result)
        with patch("service.subprocess.Popen") as popen:
            player = popen.return_value
            player.poll.return_value = None
            self.assertEqual(self.call("play", id=track["id"])["playingId"], track["id"])
            self.assertEqual(popen.call_args.args[0][0], "ffplay")
            self.assertEqual(self.call("stop")["playingId"], None)
            player.terminate.assert_called_once()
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


if __name__ == "__main__":
    unittest.main()

import contextlib
import http.client
import json
import socket
import stat
import struct
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import sidecar
from voice_protocol import ASR_RATE, MAX_INPUT_WAV, MAX_SECONDS, asr_pcm, output_wav


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=2)
        self.path = str(path)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


class SidecarTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        root = stack.enter_context(tempfile.TemporaryDirectory())
        self.path = Path(root) / "voice" / "sidecar.sock"
        stack.enter_context(sidecar.reserve_socket(self.path))
        self.server = stack.enter_context(sidecar.VoiceServer(str(self.path), sidecar.VoiceHandler))
        self.asr, self.tts = Mock(), Mock()
        self.asr.process.poll.return_value = None
        self.tts.process.poll.return_value = None
        self.server.workers = {"transcribe": self.asr, "speak": self.tts}
        thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)

    def request(self, operation, content_type=None, body=None, headers=None):
        client = UnixHTTPConnection(self.path)
        try:
            if content_type:
                client.request("POST", f"/v2/voice/{operation}", body, {"Content-Type": content_type, **(headers or {})})
            else:
                client.request("GET", operation)
            response = client.getresponse()
            return response.status, response.getheader("Content-Type"), response.read()
        finally:
            client.close()

    def test_private_socket_and_health(self):
        self.assertEqual(stat.S_IMODE(self.path.parent.stat().st_mode), 0o700)
        self.assertTrue(stat.S_ISSOCK(self.path.stat().st_mode))
        status, _, body = self.request("/health")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"transcribe": "warm", "speak": "warm"})
        self.asr.process = None
        status, _, body = self.request("/health")
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(body)["transcribe"], "cold")

    def test_transcribe_extracts_pcm_and_returns_json(self):
        self.asr.infer.return_value = "Olá".encode()
        pcm = b"\x01\x02" * 100
        raw = output_wav(pcm, ASR_RATE)
        # WAV writer metadata often contains arbitrary RIFF chunks and odd padding.
        ancillary = b"JUNK" + struct.pack("<I", 3) + b"abc\x00"
        raw = raw[:4] + struct.pack("<I", len(raw) + len(ancillary) - 8) + raw[8:36] + ancillary + raw[36:]
        status, content_type, result = self.request("transcribe", "audio/wav", raw)
        self.assertEqual((status, content_type, json.loads(result)), (200, "application/json", {"text": "Olá"}))
        self.asr.infer.assert_called_once_with(b"A" + pcm, 4096)
        for language, tag in (("en", b"E"), ("es", b"S")):
            self.assertEqual(self.request("transcribe", "audio/wav", raw, {"X-Tars-Recognition": language})[0], 200)
            self.asr.infer.assert_called_with(tag + pcm, 4096)
        self.assertEqual(self.request("transcribe", "audio/wav", raw, {"X-Tars-Recognition": "other"})[0], 400)

    def test_speak_returns_wav_and_enforces_character_limit(self):
        result = output_wav(b"\x01\x02", 24_000)
        self.tts.infer.return_value = result
        self.assertEqual(self.request("speak", "application/json", b'{"text":" Hi "}'), (200, "audio/wav", result))
        self.tts.infer.assert_called_once_with(b"Hi", sidecar.MAX_OUTPUT_WAV)
        for invalid in (b"[]", b'{"text":""}', b'{"text":"\\ud800"}', json.dumps({"text": "x" * 241}).encode()):
            self.assertEqual(self.request("speak", "application/json", invalid)[0], 400)
        self.assertEqual(self.tts.infer.call_count, 1)

    def test_rejects_wrong_format_size_or_container_before_inference(self):
        good = output_wav(b"\x00\x00", ASR_RATE)
        for invalid in (good[:-1], good + b"\x00", output_wav(b"\x00\x00", 48_000), b"\x00" * 44):
            self.assertEqual(self.request("transcribe", "audio/wav", invalid)[0], 400)
        # These headers alone must fail. A second send races the server closing the
        # socket after its 400 response, producing an intermittent BrokenPipeError.
        for mime, size in (("audio/ogg", len(good)), ("audio/wav", MAX_INPUT_WAV + 1)):
            self.assertEqual(self.request("transcribe", mime, None, {"Content-Length": str(size)})[0], 400)
        self.asr.infer.assert_not_called()

    def test_worker_failure_and_timeout_do_not_leak_details(self):
        self.tts.infer.side_effect = [TimeoutError("private"), EOFError("private")]
        for expected in (504, 503):
            status, _, result = self.request("speak", "application/json", b'{"text":"Hi"}')
            self.assertEqual(status, expected)
            self.assertNotIn(b"private", result)

    def test_socket_lock_refuses_second_owner(self):
        with self.assertRaises(BlockingIOError):
            with sidecar.reserve_socket(self.path):
                self.fail("already reserved")


class VoiceProtocolTests(unittest.TestCase):
    def test_maximum_pcm_duration_and_canonical_output(self):
        pcm = b"\x00\x00" * (ASR_RATE * MAX_SECONDS)
        wav = output_wav(pcm, ASR_RATE)
        self.assertEqual(asr_pcm(wav), pcm)
        oversized = wav[:4] + struct.pack("<I", len(wav) + 2 - 8) + wav[8:40] + struct.pack("<I", len(pcm) + 2) + pcm + b"\x00\x00"
        with self.assertRaises(ValueError):
            asr_pcm(oversized)
        with self.assertRaises(ValueError):
            output_wav(pcm + b"\x00\x00", ASR_RATE)

    def test_timed_out_worker_is_killed_and_replaced(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        runtime = Path(directory.name)
        worker_script = runtime / "worker.py"
        worker_script.write_text(
            "import socket, struct, sys, time\n"
            "s = socket.socket(fileno=int(sys.argv[1]))\n"
            "s.sendall(b'\\x00\\x00\\x00\\x05ready')\n"
            "with s.makefile('rb') as stream:\n"
            "    while header := stream.read(4):\n"
            "        size = struct.unpack('!I', header)[0]\n"
            "        data = stream.read(size)\n"
            "        if data == b'stall': time.sleep(30)\n"
            "        s.sendall(struct.pack('!I', len(data)) + data)\n",
            encoding="utf-8",
        )
        args = SimpleNamespace(profile="cpu", speaker="", language="", cpu_threads=1, runtime=runtime)
        worker = sidecar.ModelWorker(sys.executable, "speak", args, "unused")
        self.addCleanup(worker.close)
        worker.command = [sys.executable, str(worker_script)]
        worker.start(time.monotonic() + 2)
        first = worker.process
        self.assertEqual(worker.infer(b"first", 5), b"first")
        with patch.object(sidecar, "INFERENCE_SECONDS", 0.05):
            with self.assertRaises(TimeoutError):
                worker.infer(b"stall", 5)
        self.assertIsNone(worker.process)
        self.assertIsNotNone(first.poll())
        self.assertEqual(worker.infer(b"second", 6), b"second")
        self.assertNotEqual(worker.process.pid, first.pid)


if __name__ == "__main__":
    unittest.main()

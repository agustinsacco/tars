#!/usr/bin/env python3
"""Local-only Tars v2 ASR and TTS sidecar (Linux, no HTTP port)."""

import argparse
import contextlib
import fcntl
import json
import os
import re
import signal
import socket
import socketserver
import stat
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path

from voice_protocol import (
    MAX_INPUT_WAV, MAX_OUTPUT_WAV, MAX_SPEAK_JSON, MAX_TEXT, MAX_TRANSCRIPT,
    asr_pcm, receive_frame, send_frame,
)

WORKER_FILE = Path(__file__).with_name("model_worker.py").resolve()
WARMUP_SECONDS = 120
INFERENCE_SECONDS = 45


class ModelWorker:
    def __init__(self, python, operation, args, model):
        self.command = [str(python), "-B", str(WORKER_FILE)]
        self.arguments = [operation, args.profile, str(model), args.speaker, args.language, str(args.cpu_threads)]
        self.runtime = args.runtime
        self.environment = {
            key: os.environ[key] for key in (
                "PATH", "LD_LIBRARY_PATH", "ROCR_VISIBLE_DEVICES", "HIP_VISIBLE_DEVICES", "CUDA_VISIBLE_DEVICES",
            ) if key in os.environ
        }
        self.environment.update({
            "HOME": str(args.runtime),
            "HF_HUB_OFFLINE": "1",
            "HF_HUB_DISABLE_IMPLICIT_TOKEN": "1",
            "HF_HUB_DISABLE_TELEMETRY": "1",
            "TRANSFORMERS_OFFLINE": "1",
            "GRADIO_ANALYTICS_ENABLED": "False",
            "OMP_NUM_THREADS": str(args.cpu_threads),
        })
        self.process = None
        self.channel = None

    def start(self, deadline):
        self.channel, child = socket.socketpair()
        try:
            with child:
                fd = child.fileno()
                self.process = subprocess.Popen(
                    [*self.command, str(fd), *self.arguments], pass_fds=(fd,),
                    cwd=self.runtime, env=self.environment, stdin=subprocess.DEVNULL,
                )
            if receive_frame(self.channel, 5, deadline) != b"ready":
                raise ValueError("Invalid voice worker startup message")
        except BaseException:
            self.close()
            raise

    def infer(self, payload, limit):
        deadline = time.monotonic() + INFERENCE_SECONDS
        try:
            if self.channel is None:
                self.start(deadline)
            send_frame(self.channel, payload, deadline)
            return receive_frame(self.channel, limit, deadline)
        except (OSError, EOFError, ValueError):
            # An abandoned or desynchronized worker must not handle a subsequent request.
            self.close()
            raise

    def close(self):
        if self.channel is not None:
            self.channel.close()
            self.channel = None
        if self.process is not None:
            self.process.kill()
            with contextlib.suppress(subprocess.TimeoutExpired):
                self.process.wait(timeout=1)
            self.process = None


class VoiceHandler(BaseHTTPRequestHandler):
    timeout = 4

    def log_message(self, *args):
        # Do not retain media, spoken content, or caller-supplied request paths.
        pass

    def reply(self, status, data, content_type="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path != "/health":
            self.reply(404, b'{"error":"Not found"}')
            return
        status = {name: "warm" if worker.process is not None and worker.process.poll() is None else "cold"
                  for name, worker in self.server.workers.items()}
        self.reply(200 if all(value == "warm" for value in status.values()) else 503, json.dumps(status).encode())

    def request_body(self, limit, content_type):
        lengths = self.headers.get_all("Content-Length") or []
        if (self.headers.get_all("Content-Type") != [content_type]
                or "Transfer-Encoding" in self.headers
                or len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,7}", lengths[0])):
            raise ValueError("Invalid voice request headers")
        count = int(lengths[0])
        if not 0 < count <= limit:
            raise ValueError("Voice request exceeds size limit")
        data = self.rfile.read(count)
        if len(data) != count:
            raise ValueError("Truncated voice request")
        return data

    def do_POST(self):
        if self.path not in ("/v2/voice/transcribe", "/v2/voice/speak"):
            self.reply(404, b'{"error":"Not found"}')
            return
        operation = self.path.rsplit("/", 1)[1]
        transcribe = operation == "transcribe"
        try:
            if transcribe:
                payload = asr_pcm(self.request_body(MAX_INPUT_WAV, "audio/wav"))
                # The private worker protocol carries a one-byte language selector.
                language = self.headers.get("X-Tars-Recognition", "auto")
                if language not in ("auto", "en", "es"):
                    raise ValueError("Unsupported recognition language")
                payload = {"auto": b"A", "en": b"E", "es": b"S"}[language] + payload
            else:
                body = json.loads(self.request_body(MAX_SPEAK_JSON, "application/json").decode("utf-8"))
                text = body.get("text") if isinstance(body, dict) else None
                if not isinstance(text, str) or not 0 < len(text.strip()) <= MAX_TEXT:
                    raise ValueError("Expected short speech text")
                payload = text.strip().encode("utf-8")
        except (ValueError, TimeoutError, RecursionError):
            self.reply(400, b'{"error":"Invalid voice payload"}')
            return

        try:
            result = self.server.workers[operation].infer(payload, MAX_TRANSCRIPT if transcribe else MAX_OUTPUT_WAV)
            if transcribe:
                result = json.dumps({"text": result.decode("utf-8")}, ensure_ascii=False).encode("utf-8")
        except TimeoutError:
            self.reply(504, b'{"error":"Local voice inference timed out"}')
            return
        except (OSError, EOFError, ValueError):
            self.reply(503, b'{"error":"Local voice inference unavailable"}')
            return
        self.reply(200, result, "application/json" if transcribe else "audio/wav")


class VoiceServer(socketserver.UnixStreamServer):
    request_queue_size = 1

    def handle_error(self, request, client_address):
        # A disconnected client is normal; no request contents belong in the log.
        if not isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            print("Local voice request failed", file=sys.stderr)


@contextlib.contextmanager
def reserve_socket(path):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    info = path.parent.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Voice socket directory must be owned by the Tars user and private (0700)")
    lock = os.open(f"{path}.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with contextlib.suppress(FileNotFoundError):
            if not stat.S_ISSOCK(path.lstat().st_mode):
                raise ValueError("Refusing to replace a non-socket at the sidecar path")
            with socket.socket(socket.AF_UNIX) as check:
                check.settimeout(0.25)
                try:
                    check.connect(str(path))
                except ConnectionRefusedError:
                    path.unlink()
                else:
                    raise ValueError("A voice sidecar already owns that socket")
        yield
    finally:
        os.close(lock)


def run_sidecar(path, workers):
    with reserve_socket(path):
        try:
            for operation, worker in workers.items():
                print(f"Loading local voice model: {operation}", file=sys.stderr, flush=True)
                worker.start(time.monotonic() + WARMUP_SECONDS)
            with VoiceServer(str(path), VoiceHandler) as server:
                try:
                    server.workers = workers
                    print("Local voice sidecar ready", file=sys.stderr, flush=True)
                    server.serve_forever()
                finally:
                    path.unlink(missing_ok=True)
        finally:
            for worker in workers.values():
                worker.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    default_root = Path.home() / ".local/share/tars-voice"
    parser.add_argument("--socket", type=Path, default=Path.home() / ".tars/voice/sidecar.sock")
    parser.add_argument("--profile", choices=("qwen-rocm", "qwen-cpu", "cpu"), default="qwen-rocm")
    parser.add_argument("--runtime", type=Path, default=default_root / "runtime")
    parser.add_argument("--models", type=Path, default=default_root / "models")
    parser.add_argument("--speaker", default="Ryan", help="Qwen CustomVoice speaker")
    parser.add_argument("--language", default="Auto", help="Qwen TTS language; ASR auto-detects")
    parser.add_argument("--piper-voice", default="en_US-lessac-medium.onnx", help="ONNX basename at models/piper/")
    parser.add_argument("--cpu-threads", type=int, default=8)
    args = parser.parse_args()
    args.runtime = args.runtime.resolve()
    args.models = args.models.resolve()
    path = args.socket.absolute()

    if len(os.fsencode(path)) > 107:
        parser.error("The Linux Unix socket path must be at most 107 bytes")
    if not 1 <= args.cpu_threads <= 32:
        parser.error("--cpu-threads must be 1–32")
    if not re.fullmatch(r"[A-Za-z0-9_-]+\.onnx", args.piper_voice):
        parser.error("--piper-voice must be an ONNX filename, not a path")

    env_root = args.runtime / args.profile
    if args.profile == "cpu":
        piper = args.models / "piper" / args.piper_voice
        paths = {"transcribe": args.models / "faster-whisper-small", "speak": piper}
        checks = [paths["transcribe"] / "model.bin", piper, piper.with_suffix(".onnx.json")]
    else:
        paths = {"transcribe": args.models / "qwen3-asr-0.6b", "speak": args.models / "qwen3-tts-0.6b"}
        checks = [model / "model.safetensors" for model in paths.values()]
        checks.append(paths["speak"] / "speech_tokenizer/model.safetensors")
    workers = {}
    for operation, path_to_model in paths.items():
        python = env_root / ("voice" if args.profile == "cpu" else operation) / "bin/python"
        checks.append(python)
        workers[operation] = ModelWorker(python, operation, args, path_to_model)
    for required in checks:
        if not required.is_file():
            parser.error(f"Missing local file: {required}. See services/voice/README.md.")

    def stop(signum, frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    os.umask(0o077)
    try:
        run_sidecar(path, workers)
    except KeyboardInterrupt:
        return 0
    except (OSError, EOFError, ValueError) as exc:
        print(f"Cannot start local voice sidecar: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

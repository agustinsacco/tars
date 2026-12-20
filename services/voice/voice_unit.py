"""Shared systemd user unit for managed and operator-installed speech."""
from pathlib import Path
import re


def quoted(value):
    text = str(value)
    if not text.startswith('/') or any(ord(c) < 32 for c in text):
        raise ValueError('Expected an absolute path without control characters')
    return '"' + text.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%').replace('$', '$$') + '"'


def unit(home, runtime, models, profile, voice, threads):
    script = Path(__file__).resolve().with_name('sidecar.py')
    if profile not in ('cpu', 'qwen-cpu', 'qwen-rocm') or not 1 <= threads <= 32:
        raise ValueError('Invalid profile or thread limit')
    if not re.fullmatch(r'[a-zA-Z0-9_-]+\.onnx', voice):
        raise ValueError('Expected an ONNX file name')
    socket = home / 'voice/sidecar.sock'
    return f'''[Unit]
Description=TARS local speech service
After=local-fs.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 -B {quoted(script)} --runtime {quoted(runtime)} --models {quoted(models)} --profile {profile} --socket {quoted(socket)} --piper-voice {voice} --cpu-threads {threads}
Environment=HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_IMPLICIT_TOKEN=1
Restart=on-failure
RestartSec=20
UMask=0077
NoNewPrivileges=yes
RestrictAddressFamilies=AF_UNIX
TimeoutStopSec=15

[Install]
WantedBy=default.target
'''

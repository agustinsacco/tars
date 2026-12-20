"""Fixed, hash-checked CPU speech distribution. No model hub login or system installs."""
from hashlib import sha256
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import urllib.request

from cpu_wheels import REQUIREMENTS

PIP = ('https://files.pythonhosted.org/packages/44/3c/d717024885424591d5376220b5e836c2d5293ce2011523c9de23ff7bf068/pip-25.3-py3-none-any.whl',
       1778622, '9655943313a94722b7774661c21049070f6bbb0a1516bf02f7c8d5d9201514cd')
WHISPER = 'https://huggingface.co/Systran/faster-whisper-small/resolve/536b0662742c02347bc0e980a01041f333bce120/'
PIPER = 'https://huggingface.co/rhasspy/piper-voices/resolve/c6f97394e50f7b497d4c739188a49a0f1b532767/en/en_US/lessac/medium/'
MODELS = [
    ('whisper', WHISPER, 'faster-whisper-small', [
        ('config.json', 2370, 'b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828'),
        ('tokenizer.json', 2203239, 'fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab'),
        ('vocabulary.txt', 459861, '34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913'),
        ('model.bin', 483546902, '3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671'),
    ]),
    ('piper', PIPER, 'piper', [
        ('MODEL_CARD', 351, 'ce49eb457742208166d399a40cdec2c7fa9db77960930031564ab56f12882645'),
        ('en_US-lessac-medium.onnx.json', 4885, 'efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0'),
        ('en_US-lessac-medium.onnx', 63201294, '5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f'),
    ]),
]


class VerificationError(Exception):
    pass


def verify(stream, size, expected, output=None):
    digest = sha256()
    while chunk := stream.read(1024 * 1024):
        size -= len(chunk)
        if size < 0:
            raise VerificationError()
        digest.update(chunk)
        if output is not None:
            output.write(chunk)
    if size or digest.hexdigest() != expected:
        raise VerificationError()


def download(dest, url, size, expected):
    if dest.is_symlink():
        raise VerificationError()
    if dest.exists():
        with dest.open('rb') as existing:
            verify(existing, size, expected)
        return
    partial = dest.with_suffix(dest.suffix + '.part')
    partial.unlink(missing_ok=True)
    try:
        with urllib.request.urlopen(url, timeout=45) as response, partial.open('xb') as out:
            verify(response, size, expected, out)
        os.link(partial, dest)  # Atomic publish without overwriting another installation.
    finally:
        partial.unlink(missing_ok=True)


def install_runtime(root):
    target = root / 'runtime'
    fingerprint = sha256(REQUIREMENTS.encode('ascii')).digest()
    if target.exists():
        stamp = target / 'requirements.sha256'
        if (target.is_symlink() or not (target / 'cpu/voice/bin/python').is_file()
                or not stamp.is_file() or stamp.read_bytes() != fingerprint):
            raise VerificationError()
        return
    # Only this private staging directory is expendable after an interrupted install.
    stage = root / 'runtime.part'
    if stage.exists():
        shutil.rmtree(stage)
    stage.mkdir()
    env = {'HOME': str(stage), 'PATH': '/usr/bin:/bin', 'PIP_CONFIG_FILE': os.devnull}
    venv = stage / 'cpu/voice'
    subprocess.run([sys.executable, '-I', '-m', 'venv', '--without-pip', venv],
                   check=True, timeout=60, env=env)
    python = venv / 'bin/python'
    with TemporaryDirectory(dir=stage) as tmp:
        wheel = Path(tmp) / 'pip.whl'
        download(wheel, *PIP)
        requirements = Path(tmp) / 'requirements.txt'
        requirements.write_text(REQUIREMENTS, encoding='ascii')
        subprocess.run([python, '-I', wheel / 'pip', '--isolated', '--disable-pip-version-check',
                        '--no-cache-dir', 'install', '--no-input', '--no-compile', '--only-binary=:all:',
                        '--require-hashes', '-r', requirements], check=True, env=env, timeout=900)
    subprocess.run([python, '-I', '-B', '-c', 'from faster_whisper import WhisperModel; from piper import PiperVoice'],
                   env=env, check=True, timeout=90)
    (stage / 'requirements.sha256').write_bytes(fingerprint)
    stage.rename(target)


def provision(root, progress):
    root.mkdir(mode=0o700, exist_ok=True)
    if root.is_symlink() or root.stat().st_mode & 0o077 or root.stat().st_uid != os.getuid():
        raise VerificationError()
    progress('runtime')
    install_runtime(root)
    for step, base, directory, files in MODELS:
        progress(step)
        folder = root / 'models' / directory
        if folder.resolve() != folder:
            raise VerificationError()
        folder.mkdir(parents=True, exist_ok=True)
        for name, size, digest in files:
            download(folder / name, base + name, size, digest)

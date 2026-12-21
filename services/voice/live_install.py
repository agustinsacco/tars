"""Provision the pinned LIVE speech assets without touching the user service."""

from contextlib import contextmanager
from dataclasses import dataclass
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

MIB = 1 << 20
FRESH_DISK_MIB = 8 * 1024
BACKEND_DISK_MIB = 1024
PYTHON = '/usr/bin/python3'
ENV = {'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'HOME': '/nonexistent'}
ASR_FILES = ('encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt')


class LiveProblem(ValueError):
    """The message is a fixed, public problem code (never an exception from a dependency)."""


@dataclass(frozen=True)
class Asset:
    url: str
    digest: str
    size: int

    @property
    def name(self):
        return self.url.rsplit('/', 1)[1]


LLAMA = 'https://github.com/ggml-org/llama.cpp/releases/download/b13526/'
BINARIES = {
    'cpu': Asset(LLAMA + 'llama-b13526-bin-ubuntu-x64.tar.gz',
                 '517848f4ca9a4cee721bbfda48c410cc899716a2832d7dfb4edb7f57fdddde96', 24795142),
    'vulkan': Asset(LLAMA + 'llama-b13526-bin-ubuntu-vulkan-x64.tar.gz',
                    '74df2d5a31d1a462fb4da7dc9cdfcccdd42b8ad3fe2ac6deddd9c77b6f32f3e8', 29456712),
}
GEMMA = Asset('https://huggingface.co/ggml-org/gemma-4-E4B-it-GGUF/resolve/'
              '8903cb408c7df39cde2ed15fac397e6d7be92951/gemma-4-E4B-it-Q4_0.gguf',
              'a555b900214b477d8880e7832e0b8925e139b0159640036b09fe472b6f2097f2', 4590807392)
NEMOTRON = Asset('https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/'
                 'sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-160ms-int8-2026-06-11.tar.bz2',
                 'a81909a1780d84cff16d73c15e13e67d9d81d8839faf14870d507d8499f7a61a', 475273363)
PYPI = 'https://files.pythonhosted.org/packages/'
WHEELS = {
    'sherpa-onnx==2.0.4': Asset(
        PYPI + '43/73/eb35466015d61ef29a1e6f5c10fdc7ebf151108101e58e9082a5243d8f2c/'
        'sherpa_onnx-2.0.4-cp312-cp312-manylinux2014_x86_64.manylinux_2_17_x86_64.whl',
        '7b36dccf08068325026bd5424213c531620a2439b0e3486d8846e21a024d7210', 5154874),
    'sherpa-onnx-core==2.0.4': Asset(
        PYPI + 'eb/49/72fc824414b42d3f0729f9b6ed7f43c1c506b085b0f927f6217ebcbe6c02/'
        'sherpa_onnx_core-2.0.4-py3-none-manylinux2014_x86_64.whl',
        '085a997fd0d12f1b0dcc98c72dfeed8127be31d88399fb28122c524cb4585698', 11797675),
    'numpy==2.2.6': Asset(
        PYPI + '8c/3d/1e1db36cfd41f895d266b103df00ca5b3cbe965184df824dec5c08c6b803/'
        'numpy-2.2.6-cp312-cp312-manylinux_2_17_x86_64.manylinux2014_x86_64.whl',
        'fd83c01228a688733f1ded5201c678f0c53ecc1006ffbc404db9f7a899ac6249', 16527618),
}


def directory(path, *, private=True, create=False):
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    mode = path.lstat()
    if (not stat.S_ISDIR(mode.st_mode) or mode.st_uid != os.getuid()
            or mode.st_mode & (0o077 if private else 0o022)):
        raise LiveProblem('unsafe-path')
    return path


def safe_ancestors(path):
    # A world-writable ancestor can otherwise replace even an owner-only directory.
    for parent in reversed(path.parents):
        info = parent.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, os.getuid())
                or (info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX)):
            raise LiveProblem('unsafe-path')


def owner_file(info, maximum):
    return (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and not info.st_mode & 0o022 and info.st_size <= maximum)


@contextmanager
def owner_read(path, maximum):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        if not owner_file(os.fstat(stream.fileno()), maximum):
            raise LiveProblem('unsafe-path')
        yield stream


def atomic_file(path, content, *, replace=True):
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix='.live-file-')
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        if replace:
            os.replace(temporary, path)
        else:
            os.link(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


@contextmanager
def operation_lock(voice):
    fd = os.open(voice / 'live-operation.lock', os.O_CREAT | os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, 0o600)
    try:
        if not owner_file(os.fstat(fd), 0):
            raise LiveProblem('unsafe-path')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise LiveProblem('busy') from None
        yield
    finally:
        os.close(fd)


def pending_install(voice):
    path = voice / 'live-progress.json'
    if not os.path.lexists(path):
        return {}
    with owner_read(path, 1024) as source:
        record = json.load(source)
    if not isinstance(record, dict) or record.get('stage') != 'downloading':
        return {}
    try:
        with operation_lock(voice):
            return {'problem': 'interrupted'}
    except LiveProblem as exc:
        if str(exc) != 'busy':
            raise
        return dict(stage='downloading', received=record.get('received'), total=record.get('total'))


class Progress:
    def __init__(self, voice, assets):
        self.path = voice / 'live-progress.json'
        self.received = 0
        self.total = sum(asset.size for asset in assets)
        self.next_update = 0

    def write(self, stage):
        payload = {'stage': stage, 'received': self.received, 'total': self.total}
        atomic_file(self.path, json.dumps(payload, separators=(',', ':')).encode('ascii'))
        self.next_update = time.monotonic() + 0.5

    def add(self, count):
        self.received += count
        if time.monotonic() >= self.next_update:
            self.write('downloading')


def copy_verified(stream, target, asset, progress):
    digest = sha256()
    received = 0
    with target.open('xb') as output:
        while block := stream.read1(MIB):
            received += len(block)
            if received > asset.size:
                raise LiveProblem('asset-verification-failed')
            digest.update(block)
            output.write(block)
            progress.add(len(block))
        if received != asset.size or digest.hexdigest() != asset.digest:
            raise LiveProblem('asset-verification-failed')


def obtain(asset, cache, destination, progress):
    target = destination / asset.name
    cached = cache / asset.name
    if os.path.lexists(cached):
        with owner_read(cached, asset.size) as stream:
            copy_verified(stream, target, asset, progress)
        return target
    command = ['/usr/bin/curl', '-q', '--fail', '--silent', '--location', '--proto', '=https',
               '--proto-redir', '=https', '--max-redirs', '8', '--connect-timeout', '15',
               '--max-time', '1800', '--max-filesize', str(asset.size), asset.url]
    with subprocess.Popen(command, env=ENV, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as fetch:
        try:
            copy_verified(fetch.stdout, target, asset, progress)
            if fetch.wait(timeout=5) != 0:
                raise LiveProblem('download-failed')
        except LiveProblem:
            if fetch.poll() not in (None, 0):
                raise LiveProblem('download-failed') from None
            raise
        finally:
            if fetch.poll() is None:
                fetch.kill()
    return target


LIBRARY = re.compile(r'lib[A-Za-z0-9_-]+\.so(?:\.[0-9]+)*\Z')
SAFE_PART = re.compile(r'[A-Za-z0-9_.-]{1,200}\Z')


def extract(archive, destination, prefix, *, asr):
    """Strip the exact release root; write only model files or server and relative libraries."""
    destination.mkdir(mode=0o700)
    files = set()
    links = {}
    seen = set()
    size = 0
    size_limit = (768 if asr else 512) * MIB
    with tarfile.open(archive, 'r|*') as tar:
        for count, entry in enumerate(tar, 1):
            parts = PurePosixPath(entry.name).parts
            size += entry.size
            if (count > 512 or size > size_limit or entry.size < 0 or not parts or parts[0] != prefix
                    or any(not SAFE_PART.fullmatch(part) or part in ('.', '..') for part in parts)
                    or parts in seen or entry.issparse()
                    or not (entry.isdir() or entry.isreg() or entry.issym())):
                raise LiveProblem('invalid-archive')
            seen.add(parts)
            if entry.isdir():
                continue
            if len(parts) == 1:
                raise LiveProblem('invalid-archive')
            name = parts[-1]
            library = not asr and bool(LIBRARY.fullmatch(name))
            if len(parts) != 2 or not (name in ASR_FILES if asr else name == 'llama-server' or library):
                if entry.issym() and (asr or not library or not LIBRARY.fullmatch(entry.linkname)):
                    raise LiveProblem('invalid-archive')
                continue
            if entry.issym():
                if not library or not LIBRARY.fullmatch(entry.linkname):
                    raise LiveProblem('invalid-archive')
                links[name] = entry.linkname
                continue
            if not entry.size:
                raise LiveProblem('invalid-archive')
            output = destination / name
            with tar.extractfile(entry) as source, output.open('xb') as target:
                shutil.copyfileobj(source, target, MIB)
            output.chmod(0o700 if name == 'llama-server' else 0o600)
            files.add(name)
    required = set(ASR_FILES if asr else ('llama-server',))
    if not required <= files:
        raise LiveProblem('invalid-archive')
    for name, target in links.items():
        current = target
        visited = {name}
        while current in links and current not in visited:
            visited.add(current)
            current = links[current]
        if current not in files:
            raise LiveProblem('invalid-archive')
        (destination / name).symlink_to(target)


def build_env(destination, downloads):
    requirements = downloads / 'requirements.txt'
    requirements.write_text(''.join(f'{name} --hash=sha256:{wheel.digest}\n' for name, wheel in WHEELS.items()),
                            encoding='ascii')
    env = {**ENV, 'PIP_CONFIG_FILE': '/dev/null'}
    options = dict(env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=180, check=True)
    subprocess.run([PYTHON, '-I', '-B', '-m', 'venv', '--copies', str(destination)], **options)
    # venv copies /usr/bin/python3's mode even with the installer umask.
    interpreter = destination / 'bin/python'
    interpreter.chmod(0o700)
    subprocess.run([str(interpreter), '-I', '-B', '-m', 'pip', '--isolated',
                    '--disable-pip-version-check', '--no-cache-dir', 'install', '--no-index', '--no-deps',
                    '--only-binary=:all:', '--require-hashes', '--no-compile', '--find-links', str(downloads),
                    '-r', str(requirements)], **options)


def runtime_file(path, *, executable=False, size=None):
    try:
        info = path.lstat()
        return (owner_file(info, sys.maxsize) and not info.st_mode & 0o077 and info.st_size > 0
                and (size is None or info.st_size == size) and path.resolve() == path
                and (not executable or bool(info.st_mode & stat.S_IXUSR)))
    except FileNotFoundError:
        return False


def installed_backends(root):
    if not os.path.lexists(root):
        return ()
    directory(root)
    directory(root / 'bin')
    paths = (root / 'env/pyvenv.cfg', *(root / 'asr' / name for name in ASR_FILES))
    if (not all(runtime_file(path) for path in paths) or not runtime_file(root / GEMMA.name, size=GEMMA.size)
            or not runtime_file(root / 'env/bin/python', executable=True)):
        raise LiveProblem('invalid-installation')
    installed = []
    for backend in BINARIES:
        path = root / 'bin' / backend
        if os.path.lexists(path):
            directory(path)
            if not runtime_file(path / 'llama-server', executable=True):
                raise LiveProblem('invalid-installation')
            installed.append(backend)
    if not installed:
        raise LiveProblem('invalid-installation')
    return tuple(installed)


def install(voice, backend):
    root = voice / 'live-v1'
    installed = installed_backends(root)
    if backend in installed:
        return
    fresh = not installed
    if shutil.disk_usage(voice).free // MIB < (FRESH_DISK_MIB if fresh else BACKEND_DISK_MIB):
        raise LiveProblem('low-disk')
    cache = voice / 'live-cache'
    if os.path.lexists(cache):
        directory(cache)
    binary = BINARIES[backend]
    assets = (GEMMA, NEMOTRON, *WHEELS.values(), binary) if fresh else (binary,)
    # Keep verified network downloads across interrupted attempts. Never alter
    # operator-supplied live-cache files. Recheck even local copies on retry.
    resume = directory(voice / 'live-resume', create=True)
    progress = Progress(voice, assets)
    progress.write('downloading')
    try:
        with tempfile.TemporaryDirectory(dir=voice, prefix='.live-stage-') as temp:
            downloads = Path(temp) / 'downloads'
            downloads.mkdir(mode=0o700)
            staged = Path(temp) / 'runtime'
            staged.mkdir(mode=0o700)
            (staged / 'bin').mkdir(mode=0o700)
            for asset in assets:
                local = os.path.lexists(cache / asset.name)
                saved = resume / asset.name
                if not local and os.path.lexists(saved):
                    with owner_read(saved, asset.size) as stream:
                        size = 0
                        digest = sha256()
                        while block := stream.read1(MIB):
                            size += len(block)
                            digest.update(block)
                            progress.add(len(block))
                        if size != asset.size or digest.hexdigest() != asset.digest:
                            raise LiveProblem('asset-verification-failed')
                        os.link(saved, downloads / asset.name, follow_symlinks=False)
                else:
                    path = obtain(asset, cache, downloads, progress)
                    if not local:
                        os.link(path, saved)
            progress.write('downloading')
            if fresh:
                (downloads / GEMMA.name).rename(staged / GEMMA.name)
                extract(downloads / NEMOTRON.name, staged / 'asr', NEMOTRON.name.removesuffix('.tar.bz2'), asr=True)
                build_env(staged / 'env', downloads)
            # Both llama releases use the same top-level folder.
            extract(downloads / binary.name, staged / 'bin' / backend, 'llama-b13526', asr=False)
            if fresh:
                installed_backends(staged)
                source, dest = staged, root
            else:
                source, dest = staged / 'bin' / backend, root / 'bin' / backend
            if os.path.lexists(dest):
                raise LiveProblem('unsafe-path')
            source.rename(dest)
            for asset in assets:
                (resume / asset.name).unlink(missing_ok=True)
    except (ValueError, OSError, EOFError, KeyboardInterrupt, subprocess.SubprocessError, tarfile.TarError):
        progress.write('failed')
        raise
    progress.write('idle')

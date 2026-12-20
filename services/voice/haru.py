"""Foreground Haru lab. A private Unix socket is the only path into the GPU sandbox."""

import asyncio
import contextlib
import hashlib
import fcntl
import socket
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys

MODEL = '1fcecab82259ba0f6fa2c229f35f56700d8fd3e6fcceaba102dae0879cc79123'
ROOT = Path.home() / '.local/share/tars-voice/haru-3eafc24'
PORT = 17851


def memory():
    # Radiance on integrated GPUs reserves 1/8 of physical RAM in addition to the model.
    fields = {line.split(':')[0]: int(line.split()[1]) // 1024
              for line in Path('/proc/meminfo').read_text().splitlines()
              if line.startswith(('MemTotal:', 'MemAvailable:'))}
    return fields['MemAvailable'], fields['MemTotal'] // 8 + 13 * 1024


def private(directory):
    info = directory.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
            or info.st_mode & 0o077 or directory.resolve() != directory):
        raise ValueError('Expected a private, owner-controlled directory.')


def check(home):
    directory = home / 'data/gateway/duplex'
    private(home / 'data/gateway')
    private(ROOT)
    for name in ('haru.rad', 'clang/bin/radiance', 'clang/radiance_home/kernels/libhalo.so',
                 'clang/radiance_home/architectures/haru.so'):
        path = ROOT / name
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o022 or path.resolve() != path):
            raise ValueError('Invalid Haru installation.')
    if Path('/sys/module/amdgpu/parameters/cwsr_enable').read_text().strip() != '1':
        raise ValueError('Haru requires AMD compute wave save/restore.')
    if len(os.fsencode(directory / 'engine.sock')) > 107:
        raise ValueError('Haru socket path exceeds the Linux limit.')
    return directory


def run(home):
    directory = check(home)
    available, required = memory()
    if available < required:
        raise ValueError(f'Haru needs at least {required} MiB available; found {available} MiB. No service changed.')
    with (ROOT / 'haru.rad').open('rb') as stream:
        digest = hashlib.sha256()
        while block := stream.read(4 * 1024 * 1024):
            digest.update(block)
        if digest.hexdigest() != MODEL:
            raise ValueError('Haru model verification failed.')
    if memory()[0] < required:
        raise ValueError('Not enough memory after verification.')
    directory.mkdir(mode=0o700, exist_ok=True)
    private(directory)
    # No home, control socket, inherited service environment or external network inside.
    command = ['/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session',
               '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp',
               '--setenv', 'LD_LIBRARY_PATH', '/opt/rocm/lib', '--setenv', 'RADIANCE_HOME', '/app/radiance_home',
               '--setenv', 'RADIANCE_KERNELS', 'libhalo', '--proc', '/proc', '--dev', '/dev',
               '--tmpfs', '/tmp', '--chdir', '/tmp']
    for path in ('/usr', '/opt/rocm-7.2.4', '/etc/ld.so.cache', '/sys'):
        command.extend(['--ro-bind', path, path])
    for target, link in [('rocm-7.2.4', '/opt/rocm'), ('usr/bin', '/bin'),
                         ('usr/lib', '/lib'), ('usr/lib64', '/lib64')]:
        command.extend(['--symlink', target, link])
    for path in ('/dev/kfd', '/dev/dri/renderD128'):
        command.extend(['--dev-bind', path, path])
    command.extend(['--ro-bind', str(ROOT / 'clang'), '/app', '--ro-bind', str(ROOT / 'haru.rad'),
                    '/haru.rad', '--ro-bind', str(Path(__file__).resolve()), '/bridge.py',
                    '--bind', str(directory), '/bridge', '/usr/bin/python3', '-I', '-B', '/bridge.py', 'serve'])
    return subprocess.run(command, check=False).returncode


async def copy(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()


async def bridge(reader, writer):
    upstream = None
    tasks = []
    try:
        source, upstream = await asyncio.open_connection('127.0.0.1', PORT)
        tasks = [asyncio.create_task(copy(reader, upstream)), asyncio.create_task(copy(source, writer))]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    except OSError:
        pass
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if upstream:
            upstream.close()
        writer.close()


@contextlib.contextmanager
def listener(directory):
    # A killed namespace cannot clean up its socket. Serialize restart and only
    # replace a refused connection at our exact, private socket path.
    path = str(directory / 'engine.sock')
    with open(directory / 'engine.lock', 'a', encoding='ascii') as lock, socket.socket(socket.AF_UNIX) as sock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if os.path.lexists(path):
            before = os.lstat(path)
            if not stat.S_ISSOCK(before.st_mode) or before.st_uid != os.getuid():
                raise ValueError('Unsafe bridge socket.')
            with socket.socket(socket.AF_UNIX) as probe:
                probe.settimeout(0.25)
                try:
                    probe.connect(path)
                except ConnectionRefusedError:
                    if os.path.samestat(before, os.lstat(path)):
                        os.unlink(path)
                else:
                    raise ValueError('Bridge already active.')
        sock.bind(path)
        owned = os.lstat(path)
        os.chmod(path, 0o600)
        try:
            yield sock
        finally:
            with contextlib.suppress(FileNotFoundError):
                if os.path.samestat(owned, os.lstat(path)):
                    os.unlink(path)


async def serve(sock):
    # Do not forward native model logs: they may contain private speech or a character card.
    child = await asyncio.create_subprocess_exec(
        '/app/bin/radiance', '--model', '/haru.rad', '--host', '127.0.0.1', '--port', str(PORT),
        '--tp', '1', '--max-model-len', '14500', '--max-num-seqs', '1', '--num-speculative-tokens', '0',
        '--duplex-max-lanes', '1', '--duplex-max-ctx', '14500',
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, child.terminate)
    try:
        async with await asyncio.start_unix_server(bridge, sock=sock):
            return await child.wait()
    finally:
        if child.returncode is None:
            child.terminate()
            await child.wait()


if __name__ == '__main__':
    os.umask(0o077)
    try:
        if sys.argv[1:] == ['serve'] and __file__ == '/bridge.py':
            with listener(Path('/bridge')) as bridge_socket:
                sys.exit(asyncio.run(serve(bridge_socket)))
        if len(sys.argv) != 3 or sys.argv[1] != 'run' or os.getuid() == 0:
            raise ValueError('Use tars voice realtime run as the Tars user.')
        sys.exit(run(Path(sys.argv[2])))
    except ValueError as error:
        sys.exit(str(error))
    except OSError:
        sys.exit('Haru could not start. Check installation, permissions and the private socket.')

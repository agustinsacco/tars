"""Private bridge for the Tars CLI and companion. Never return subprocess diagnostics."""
import fcntl
import http.client
import importlib.util
import json
import os
from pathlib import Path
import platform
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time

# The bridge runs in Python isolated mode, without the current directory or user site.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from provision import provision, VerificationError
from voice_protocol import MAX_OUTPUT_WAV, MAX_TRANSCRIPT, output_wav
from voice_unit import unit

UNIT = 'tars-voice.service'
MARKER = '# Managed by Tars local speech\n'
TIMEOUTS = {'setup': '2100s', 'start': '380s', 'stop': '50s', 'restart': '380s', 'test': '110s'}
ACTIVE = ('queued', 'runtime', 'whisper', 'piper', 'unit', 'starting', 'stopping', 'warming', 'testing')


def systemctl(*args, inspect=False):
    result = subprocess.run(['/usr/bin/systemctl', '--user', '--no-ask-password', '--no-pager', *args],
                            timeout=3 if inspect else 35, stdout=subprocess.PIPE if inspect else subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, check=not inspect, text=True)
    if inspect:
        return dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)


def request(path, endpoint, payload=None, content_type='application/json', limit=256):
    timeout = 1 if payload is None else 50
    client = http.client.HTTPConnection('localhost', timeout=timeout)
    try:
        client.sock = socket.socket(socket.AF_UNIX)
        client.sock.settimeout(timeout)
        client.sock.connect(str(path))
        client.request('GET' if payload is None else 'POST', endpoint, payload, {'Content-Type': content_type})
        response = client.getresponse()
        if response.status != 200 or not 0 < int(response.getheader('Content-Length', '0')) <= limit:
            raise ValueError()
        return response.read(limit + 1)
    finally:
        client.close()


def healthy(path):
    try:
        health = json.loads(request(path, '/health'))
        return health.get('transcribe') == 'warm' and health.get('speak') == 'warm'
    except (OSError, ValueError, AttributeError, http.client.HTTPException):
        return False


def test_speech(path):
    # Exercise both warm workers without a microphone, a file, or a transcript in the status.
    wav = request(path, '/v2/voice/speak', b'{"text":"Testing local speech on this computer."}',
                  limit=MAX_OUTPUT_WAV)
    rate = struct.unpack_from('<I', wav, 24)[0]
    if output_wav(wav[44:], rate) != wav:
        raise ValueError()
    count = (len(wav) - 44) // 2
    pcm = bytearray()
    for index in range(count * 16000 // rate):
        offset = 44 + (index * rate // 16000) * 2
        pcm.extend(wav[offset:offset + 2])
    result = request(path, '/v2/voice/transcribe', output_wav(pcm, 16000), 'audio/wav', 6 * MAX_TRANSCRIPT + 32)
    text = json.loads(result).get('text')
    if not isinstance(text, str) or not text.strip():
        raise ValueError()


class Manager:
    def __init__(self, home):
        self.home = home.resolve()
        self.voice = self.home / 'voice'
        self.socket = self.voice / 'sidecar.sock'
        self.root = self.voice / 'managed-cpu-v1'
        self.unit = Path.home() / '.config/systemd/user' / UNIT
        self.state = self.voice / 'management.json'
        self.lock = self.voice / 'management.lock'

    def content(self):
        return MARKER + unit(self.home, self.root / 'runtime', self.root / 'models', 'cpu',
                             'en_US-lessac-medium.onnx', 5)

    def service(self):
        try:
            props = systemctl('show', '--property=LoadState,ActiveState,UnitFileState,FragmentPath', UNIT, inspect=True)
        except (OSError, subprocess.SubprocessError):
            props = {}
        load = props.get('LoadState')
        if load in ('loaded', 'not-found'):
            fragment = props.get('FragmentPath')
            if self.unit.is_file() and not self.unit.is_symlink() and self.unit.stat().st_size < 16384:
                content = self.unit.read_bytes()
                if content.startswith(MARKER.encode()):
                    if content != self.content().encode() or (fragment and Path(fragment) != self.unit):
                        return 'unavailable', False, False, 'conflict'
                    # The unit may have been published just before a crash, before daemon-reload.
                    load = 'managed'
            if load in ('loaded', 'managed'):
                return ('managed' if load == 'managed' else 'external',
                        props.get('ActiveState') in ('active', 'activating', 'reloading', 'deactivating'),
                        props.get('UnitFileState') == 'enabled', None)
        if self.socket.is_socket():
            return 'manual', True, False, None
        if load != 'not-found':
            return 'unavailable', False, False, 'manager'
        if self.unit.exists() or self.unit.is_symlink():
            return 'unavailable', False, False, 'conflict'
        libc, version = platform.libc_ver()
        if (platform.machine() != 'x86_64' or not (3, 10) <= sys.version_info[:2] <= (3, 12)
                or libc != 'glibc' or tuple(map(int, version.split('.')[:2])) < (2, 28)
                or not importlib.util.find_spec('venv')):
            return 'unavailable', False, False, 'platform'
        return 'none', False, False, None

    def publish(self):
        self.unit.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=self.unit.parent) as output:
            output.write(self.content().encode())
            output.flush()
            os.link(output.name, self.unit)

    def save(self, action, step):
        with tempfile.NamedTemporaryFile(dir=self.voice, delete=False) as output:
            output.write(json.dumps({'action': action, 'step': step}).encode())
        os.replace(output.name, self.state)

    def work(self, action):
        step = 'queued'

        def progress(stage):
            nonlocal step
            step = stage
            self.save(action, stage)

        try:
            if action == 'test':
                progress('testing')
                test_speech(self.socket)
                progress('tested')
                return
            service = self.service()[0]
            if service == 'none' and action == 'setup':
                provision(self.root, progress)
                progress('unit')
                if self.service()[0] != 'none' or self.socket.exists():
                    progress('conflict')
                    return
                self.publish()
                service = 'managed'
            if service not in ('managed', 'external') or (service == 'external' and action == 'setup'):
                progress('conflict')
                return
            if action == 'stop':
                progress('stopping')
                if service == 'managed':
                    systemctl('disable', '--now', UNIT)
                else:
                    systemctl('stop', UNIT)
            else:
                progress('starting')
                if service == 'managed':
                    systemctl('daemon-reload')
                    systemctl('enable', UNIT)
                systemctl('restart' if action == 'restart' else 'start', UNIT)
                progress('warming')
                deadline = time.monotonic() + 250
                while not healthy(self.socket):
                    if time.monotonic() > deadline:
                        progress('cold')
                        return
                    time.sleep(2)
            progress('done')
        except VerificationError:
            progress('verification')
        except Exception:
            progress({'runtime': 'runtime-error', 'whisper': 'download', 'piper': 'download',
                      'testing': 'test-error'}.get(step, 'service-error'))

    def dispatch(self, action):
        if len(os.fsencode(self.socket)) > 107:
            return {'step': 'path'}
        if action != 'status':
            self.voice.mkdir(mode=0o700, exist_ok=True)
        if self.voice.exists() or self.voice.is_symlink():
            info = self.voice.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                return {'step': 'private'}
        service, running, autostart, error = self.service()
        result = dict(service=service, running=running, autostart=autostart, ready=healthy(self.socket), busy=False)
        if action == 'status' and not self.lock.exists():
            return self.snapshot(action, None, result, error)
        fd = os.open(self.lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                result['busy'] = True
            return self.snapshot(action, fd, result, error)
        finally:
            os.close(fd)

    def snapshot(self, action, fd, result, error):
        service = result['service']
        if action == 'status' or result['busy']:
            if self.state.is_file() and self.state.stat().st_size <= 512:
                saved = json.loads(self.state.read_bytes())
                step = saved.get('step')
                if step in ACTIVE and not result['busy']:
                    step = 'interrupted'
                return dict(result, action=saved.get('action'), step=error or step)
            return dict(result, step=error or 'idle')
        if action == 'test':
            if not result['ready']:
                return dict(result, step='cold')
        elif error or service == 'manual' or (action == 'setup' and service == 'external'):
            return dict(result, step=error or 'conflict')
        elif action != 'setup' and service == 'none':
            return dict(result, step='missing')
        self.save(action, 'queued')
        # A second process (CLI or gateway) sees the same flock. The watchdog inherits it
        # until completion, including across a gateway restart or a worker timeout.
        subprocess.Popen(['/usr/bin/timeout', '--kill-after=10s', TIMEOUTS[action], sys.executable, '-I', '-B',
                          str(Path(__file__).resolve()), str(self.home), action, 'worker'],
                         pass_fds=(fd,), start_new_session=True, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return dict(result, busy=True, action=action, step='queued')


if __name__ == '__main__':
    os.umask(0o077)
    manager = Manager(Path(sys.argv[1]))
    command = sys.argv[2]
    if os.getuid() == 0 or command not in (*TIMEOUTS, 'status'):
        sys.exit(1)
    if len(sys.argv) == 4 and sys.argv[3] == 'worker':
        manager.work(command)
    else:
        print(json.dumps(manager.dispatch(command)))

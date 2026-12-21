"""Isolated GPU speech provider. The gateway handles consent and sends only local PCM requests."""
import fcntl
from hashlib import sha256
import http.client
import json
import os
from pathlib import Path
import platform
import re
import resource
import socket
import stat
import subprocess
import sys
import tempfile
import time
import wave

sys.path.insert(0, str(Path(__file__).resolve().parent))
from gufo_models import MODELS, prepare, present, VerificationError

# GHCR gufo-runtime:0.43.0, linux/amd64. Podman inspect reports the config hash as Image.
IMAGE = 'ghcr.io/gufo-org/toolboxes/gufo-runtime@sha256:c4595aabf4e4222b0daa2966e851ef05612c3bc3704e12569fb838c4ae34cf6d'
IMAGE_ID = 'cabf878485ba97fcd047f32bdacb47df4ef5ea478f41b5cd2afe23690daf248e'
LABEL = 'io.tars.voice.gufo'
HOST, PORT = '127.0.0.1', 17839
SERVE = ['gufo', 'serve', '--host', HOST, '--port', str(PORT), 'tts', '--model', '/models',
         '--served-model-name', 'tars-voice', '--log-level', 'error']
def serve_args(engine):
    # Never accept client-provided paths, URLs, transcripts or additional mounts.
    return SERVE + (['--voice', 'local=/reference.wav'] if engine == 'base' else [])


MIN_MIB = 8192
PROGRESS = {
    'queued': 'Starting local voice operation…',
    'pull': 'Installing the pinned Gufo GPU image…',
    'download': 'Downloading and verifying Qwen3-TTS…',
    'verify': 'Checking the local model and GPU resources…',
    'stop': 'Unloading the local GPU voice…',
    'start': 'Loading Qwen3-TTS on the GPU…',
}
ERRORS = {
    'reference': 'Provide a private mono 24 kHz PCM16 reference.wav (2–12 seconds) in voice/gufo-v1 on the host.',
    'private': 'Check ownership and permissions (0700) of the private voice folders.',
    'interrupted': 'The last voice operation was interrupted. Retry it.',
    'pull': 'Check rootless Podman, free space and access to the public Gufo image on GHCR.',
    'download': 'Check free space and access to the public Qwen model on Hugging Face.',
    'verify': 'Model or image missing or invalid. Check the local installation.',
    'memory': 'Free at least 8 GiB of system memory before loading a GPU voice.',
    'conflict': 'Another service or container was found. Nothing unrelated was stopped.',
    'stop': 'Failed to unload the managed GPU voice. Check rootless Podman.',
    'start': 'Gufo did not become ready. Check GPU access, memory and rootless Podman.',
    'runtime': 'Could not inspect the managed Gufo runtime. Check rootless Podman.',
}


def available_mib():
    for line in Path('/proc/meminfo').read_text().splitlines():
        if line.startswith('MemAvailable:'):
            return int(line.split()[1]) // 1024
    return 0


def render_device():
    if (os.getuid() == 0 or platform.machine() != 'x86_64'
            or not all(os.access(path, os.X_OK) for path in ('/usr/bin/podman', '/usr/bin/crun'))
            or not os.access('/dev/kfd', os.R_OK | os.W_OK)):
        return None
    for path in Path('/sys/class/kfd/kfd/topology/nodes').glob('*/properties'):
        props = dict(line.split() for line in path.read_text().splitlines() if len(line.split()) == 2)
        minor = props.get('drm_render_minor', '')
        if props.get('gfx_target_version') == '110501' and minor.isdecimal():
            device = '/dev/dri/renderD' + minor
            if os.access(device, os.R_OK | os.W_OK):
                return device
    return None


def environment():
    return {'PATH': '/usr/bin:/bin', 'HOME': str(Path.home()), 'XDG_RUNTIME_DIR': f'/run/user/{os.getuid()}'}


def podman(*args, timeout=2, check=True):
    return subprocess.run(['/usr/bin/podman', '--remote=false', '--runtime=crun', *args],
                          env=environment(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=timeout, text=True, check=check)


def owns_listener(pid):
    # Gufo has no API authentication. A successful HTTP response alone proves nothing.
    with Path('/proc/net/tcp').open() as sockets:
        matches = [row[9] for row in map(str.split, sockets)
                   if row[1] == f'0100007F:{PORT:04X}' and row[3] == '0A' and row[7] == str(os.getuid())]
    if len(matches) != 1:
        return False
    for fd in Path(f'/proc/{pid}/fd').iterdir():
        try:
            if os.readlink(fd) == f'socket:[{matches[0]}]':
                return True
        except FileNotFoundError:
            continue
    return False


def ready(pid, engine):
    client = http.client.HTTPConnection(HOST, PORT, timeout=0.8)
    try:
        if not owns_listener(pid):
            return False
        client.request('GET', '/v1/audio/voices')
        response = client.getresponse()
        if response.status != 200:
            return False
        body = response.read(8193)
        if len(body) > 8192:
            return False
        expected = {'custom': 'ryan', 'design': 'voice-design', 'base': 'local'}[engine]
        return any(item['id'] == expected and item['model'] == 'tars-voice'
                   for item in json.loads(body)['data'])
    except (OSError, http.client.HTTPException, ValueError, TypeError, KeyError):
        return False
    finally:
        client.close()


class Failure(Exception):
    """Only fixed error codes may cross the worker boundary."""


class Gufo:
    def __init__(self, home):
        self.home = home.resolve()
        self.root = self.home / 'voice' / 'gufo-v1'
        self.lock = self.root / 'job.lock'
        self.state = self.root / 'job.json'
        self.cid = self.root / 'container.id'
        self.owner = sha256(os.fsencode(self.root)).hexdigest()

    def private(self, create):
        if ':' in str(self.root):  # Podman -v source delimiter
            raise Failure('private')
        for directory in (self.root.parent, self.root):
            if create:
                directory.mkdir(mode=0o700, exist_ok=True)
            if directory.exists() or directory.is_symlink():
                info = directory.lstat()
                if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                    raise Failure('private')

    def save(self, step):
        with tempfile.NamedTemporaryFile(dir=self.root, delete=False) as out:
            out.write(json.dumps({'step': step}).encode())
        os.replace(out.name, self.state)

    def image_present(self):
        return podman('image', 'exists', IMAGE, check=False).returncode == 0

    def install(self, engine):
        self.save('pull')
        if not self.image_present():
            with tempfile.NamedTemporaryFile(dir=self.root) as auth:
                auth.write(b'{"auths":{}}')
                auth.flush()
                podman('pull', '--quiet', '--tls-verify=true', '--authfile', auth.name, IMAGE, timeout=2400)
        if not self.image_present():
            raise Failure('pull')
        self.save('download')
        prepare(self.root / engine, engine, install=True)

    def container(self):
        if not self.cid.exists():
            return None
        if self.cid.is_symlink() or not self.cid.is_file() or self.cid.stat().st_size > 66:
            raise Failure('conflict')
        cid = self.cid.read_text().strip()
        if not re.fullmatch('[0-9a-f]{64}', cid):
            raise Failure('conflict')
        result = podman('container', 'inspect', cid, check=False)
        if result.returncode:
            if podman('container', 'exists', cid, check=False).returncode == 1:
                return None
            raise Failure('runtime')
        info, = json.loads(result.stdout)
        config = info['Config']
        label = config['Labels'].get(LABEL)
        engine = next((key for key in MODELS if label == f'{self.owner}:{key}'), None)
        if info['Id'] != cid or info['Image'] != IMAGE_ID or not engine or config['Cmd'] != serve_args(engine):
            raise Failure('conflict')
        return cid, engine, info['State']['Pid'] if info['State']['Running'] else 0

    def stop(self, cid):
        self.save('stop')
        podman('stop', '--time=10', cid, timeout=20)
        # Podman's auto-removal deletes its cidfile. Never let delayed cleanup delete a new ID.
        deadline = time.monotonic() + 10
        while self.cid.exists():
            if time.monotonic() >= deadline:
                raise Failure('stop')
            time.sleep(0.1)

    def reference_mount(self):
        path = self.root / 'reference.wav'
        try:
            info = path.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_mode & 0o077 or info.st_nlink != 1 or info.st_size > 600000):
                raise Failure('reference')
            with wave.open(str(path), 'rb') as audio:
                n = audio.getnframes()
                if (audio.getnchannels() != 1 or audio.getsampwidth() != 2
                        or audio.getframerate() != 24000 or not 48000 <= n <= 288000
                        or audio.getcomptype() != 'NONE' or len(audio.readframes(n)) != n * 2):
                    raise Failure('reference')
        except (OSError, EOFError, wave.Error) as exc:
            raise Failure('reference') from exc
        return ['-v', f'{path}:/reference.wav:ro']

    def load(self, engine, device):
        self.save('verify')
        old = self.container()
        reference = self.reference_mount() if engine == 'base' else []
        if engine != 'piper':
            if old and old[1] == engine and ready(old[2], engine):
                return
            if not device or not self.image_present():
                raise Failure('verify')
            if available_mib() < MIN_MIB:
                raise Failure('memory')
            prepare(self.root / engine, engine, install=False)
        if old:
            self.stop(old[0])
        if engine == 'piper':
            return
        self.save('start')
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind((HOST, PORT))
            except OSError:
                raise Failure('conflict')
        if available_mib() < MIN_MIB:
            raise Failure('memory')
        # --rm normally removes this. Only an absent or explicitly stopped ID may be retired.
        self.cid.unlink(missing_ok=True)
        memlock = ['--ulimit', 'memlock=-1'] if resource.getrlimit(resource.RLIMIT_MEMLOCK)[1] == resource.RLIM_INFINITY else []
        podman('run', '--detach', '--rm', '--cidfile', str(self.cid), '--label', f'{LABEL}={self.owner}:{engine}',
               '--pull=never', '--log-driver=none', '--http-proxy=false', '--network', 'host',
               '--userns=keep-id:uid=1000,gid=1000', '--group-add', 'keep-groups', '--cap-drop=all',
               '--security-opt=no-new-privileges', '--device', '/dev/kfd', '--device', device, *memlock,
               '-v', f'{self.root / engine}:/models:ro', *reference, IMAGE, *serve_args(engine), timeout=45)
        deadline = time.monotonic() + 150
        while True:
            current = self.container()
            if not current or not current[2]:
                raise Failure('start')
            if current[1] == engine and ready(current[2], engine):
                return
            if time.monotonic() >= deadline:
                self.stop(current[0])
                raise Failure('start')
            time.sleep(1)

    def work(self, action, engine):
        try:
            if action == 'install':
                self.install(engine)
            else:
                self.load(engine, render_device())
            self.save('loaded' if action == 'load' and engine != 'piper' else 'idle')
        except Failure as exc:
            self.save('error:' + str(exc))
        except VerificationError:
            self.save('error:verify')
        except Exception:
            step = json.loads(self.state.read_bytes())['step']
            self.save('error:' + (step if step in ERRORS else 'runtime'))

    def dispatch(self, action, engine=None):
        result = dict(supported=False, installed=[], active=None, busy=False, message='',
                      failed=False, availableMiB=available_mib())
        try:
            result['canUnload'] = bool(os.getuid() and self.cid.exists())
            result['supported'] = bool(render_device())
            # An operator can still release our container if access to the GPU went away.
            recovery = result['canUnload'] and (action == 'status' or (action == 'load' and engine == 'piper'))
            if not result['supported'] and not recovery:
                return dict(result, message='GPU voices need Linux x86-64, accessible AMD gfx1151 and rootless Podman/crun.')
            self.private(action != 'status')
            installed = [key for key in MODELS if present(self.root / key, key)]
            if installed and self.image_present():
                result['installed'] = installed
            if action == 'status' and not self.lock.exists() and not self.cid.exists():
                return result
            fd = os.open(self.lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
            try:
                try:
                    if action == 'status':
                        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                        fcntl.flock(fd, fcntl.LOCK_UN)
                    else:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    result['busy'] = True
                if action != 'status' and not result['busy']:
                    self.save('queued')
                    # The detached watchdog inherits the lock until the worker exits or times out.
                    subprocess.Popen(['/usr/bin/timeout', '--kill-after=10s', '4800s' if action == 'install' else '300s',
                                      sys.executable, '-I', '-B', str(Path(__file__).resolve()), str(self.home),
                                      action, engine, str(fd)], pass_fds=(fd,), env=environment(), start_new_session=True,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    return dict(result, busy=True, message=PROGRESS['queued'])
                step = json.loads(self.state.read_bytes())['step'] if self.state.is_file() else 'idle'
                if result['busy']:
                    return dict(result, message=PROGRESS.get(step, PROGRESS['queued']))
                current = self.container()
                if result['supported'] and current and current[2] and ready(current[2], current[1]):
                    result['active'] = current[1]
                if step in PROGRESS:
                    raise Failure('interrupted')
                if step.startswith('error:'):
                    raise Failure(step[6:])
                if not result['active'] and (current or step == 'loaded'):
                    raise Failure('start')
                return result
            finally:
                os.close(fd)
        except Failure as exc:
            return dict(result, failed=True, message=ERRORS.get(str(exc), ERRORS['runtime']))
        except Exception:
            return dict(result, failed=True, message=ERRORS['runtime'])


if __name__ == '__main__':
    os.umask(0o077)
    manager = Gufo(Path(sys.argv[1]))
    command, *args = sys.argv[2:]
    if command == 'status' and not args:
        print(json.dumps(manager.dispatch(command)))
    elif (command in ('install', 'load') and len(args) in (1, 2)
          and (args[0] in MODELS or (command == 'load' and args[0] == 'piper'))):
        if len(args) == 1:
            print(json.dumps(manager.dispatch(command, args[0])))
        else:
            manager.private(False)
            fd = int(args[1])
            if not os.getuid() or not os.path.samestat(manager.lock.stat(), os.fstat(fd)):
                sys.exit(1)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            manager.work(command, args[0])
    else:
        sys.exit(1)

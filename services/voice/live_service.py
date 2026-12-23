"""Manage the owner-opted-in LIVE runtime and exactly one systemd user unit."""

import grp
import importlib.util
import json
import os
from pathlib import Path
import pwd
import resource
import shutil
import stat
import subprocess
import sys
import tarfile

# The CLI and ExecStart are both invoked with Python -I.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import live_install as provision
from live_install import LiveProblem
from live_models import DEFAULT_MODEL
from voice_unit import quoted

NAME = 'tars-live.service'
BWRAP = '/usr/bin/bwrap'
RENDER = '/dev/dri/renderD128'
VENDOR = '/sys/class/drm/renderD128/device/vendor'
RADEON = '/usr/share/vulkan/icd.d/radeon_icd.json'
MIN_MEMORY_MIB = DEFAULT_MODEL.min_memory_mib


def available_memory():
    with open('/proc/meminfo', encoding='ascii') as source:
        for line in source:
            if line.startswith('MemAvailable:'):
                return int(line.split()[1]) // 1024
    return 0


def supported(backend):
    if (sys.platform != 'linux' or os.uname().machine != 'x86_64' or sys.version_info[:2] != (3, 12)
            or not os.access(BWRAP, os.X_OK) or not os.access('/usr/bin/curl', os.X_OK)
            or importlib.util.find_spec('ensurepip') is None):
        return False
    if backend == 'vulkan':
        try:
            return (stat.S_ISCHR(os.stat(RENDER).st_mode) and os.access(RENDER, os.R_OK | os.W_OK)
                    and Path(VENDOR).read_text(encoding='ascii').strip() == '0x1002'
                    and Path(RADEON).is_file() and Path('/usr/lib/x86_64-linux-gnu/libvulkan.so.1').is_file())
        except (OSError, ValueError):
            return False
    return True


def owner_home():
    return Path(pwd.getpwuid(os.getuid()).pw_dir)


def validate_home(home):
    quoted(home)
    if home == Path('/') or home == owner_home() or '..' in home.parts:
        raise LiveProblem('unsafe-path')
    provision.safe_ancestors(home)
    provision.directory(home, private=False)


def socket_directory(home, *, create=False):
    path = home / 'data/gateway/live'
    if len(os.fsencode(path / 'agent.sock')) > 107:
        raise LiveProblem('socket-path-too-long')
    for folder, private in ((home / 'data', False), (path.parent, True), (path, True)):
        if create or os.path.lexists(folder):
            provision.directory(folder, private=private, create=create)
    return path


def unit(home, backend):
    script = Path(__file__).resolve()
    if backend not in provision.BINARIES:
        raise LiveProblem('invalid-request')
    return f'''# Managed by TARS LIVE v1
[Unit]
Description=TARS local LIVE voice
StartLimitIntervalSec=600
StartLimitBurst=3

[Service]
Type=simple
ExecStart=/usr/bin/python3 -I -B {quoted(script)} run {quoted(home)} {backend}
UMask=0077
MemoryMax=14G
MemorySwapMax=0
LimitCORE=0
Restart=on-failure
RestartSec=30
TimeoutStopSec=15

[Install]
WantedBy=default.target
'''.encode('utf-8')


def ctl(*args):
    runtime = f'/run/user/{os.getuid()}'
    try:
        result = subprocess.run(['/usr/bin/systemctl', '--user', '--no-ask-password', '--no-pager', *args],
                                env={**provision.ENV, 'XDG_RUNTIME_DIR': runtime}, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=35, check=True, text=True)
    except (OSError, subprocess.SubprocessError, UnicodeError):
        raise LiveProblem('user-manager-unavailable') from None
    return result.stdout


def unit_path():
    return owner_home() / '.config/systemd/user' / NAME


def unit_directories(path, *, create=False):
    # Ubuntu's default umask creates 0775 directories under a user-private group.
    # Do not chmod shared systemd configuration or trust a group with other accounts.
    account = owner_home()
    provision.safe_ancestors(account / '.config')
    for directory in (account / '.config', account / '.config/systemd', path.parent):
        if create:
            directory.mkdir(mode=0o700, exist_ok=True)
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o002:
            raise LiveProblem('unsafe-path')
        if info.st_mode & 0o020:
            owner = pwd.getpwuid(os.getuid())
            group = grp.getgrgid(info.st_gid)
            if (info.st_gid != owner.pw_gid or group.gr_name != owner.pw_name
                    or set(group.gr_mem) - {owner.pw_name}
                    or any(p.pw_gid == info.st_gid and p.pw_uid != owner.pw_uid for p in pwd.getpwall())
                    or 'system.posix_acl_access' in os.listxattr(directory)):
                raise LiveProblem('unsafe-path')


def unit_backend(path, home):
    try:
        unit_directories(path)
        with provision.owner_read(path, 8192) as stream:
            content = stream.read(8193)
    except FileNotFoundError:
        return None
    except (OSError, LiveProblem):
        raise LiveProblem('externally-managed-unit') from None
    for backend in provision.BINARIES:
        if content == unit(home, backend):
            return backend
    raise LiveProblem('externally-managed-unit')


def unit_properties(path, *, allow_missing):
    names = 'FragmentPath,DropInPaths,LoadState,UnitFileState,ActiveState,NeedDaemonReload'
    props = dict(line.split('=', 1) for line in ctl('show', '--property=' + names, NAME).splitlines() if '=' in line)
    if props.get('DropInPaths') != '':
        raise LiveProblem('externally-managed-unit')
    if allow_missing and props.get('LoadState') == 'not-found' and props.get('FragmentPath') == '':
        return props
    if props.get('LoadState') != 'loaded' or props.get('FragmentPath') != str(path):
        raise LiveProblem('externally-managed-unit')
    return props


def status(home, requested):
    voice = home / 'voice'
    backend = requested or 'cpu'
    installed = ()
    progress = {}
    available = free = 0
    enabled = running = False
    problem = None
    try:
        validate_home(home)
        available = available_memory()
        if os.path.lexists(voice):
            provision.directory(voice)
            progress = provision.pending_install(voice)
        free = shutil.disk_usage(voice if voice.is_dir() else home).free // provision.MIB
        installed = provision.installed_backends(voice / 'live-v1')
        path = unit_path()
        selected = unit_backend(path, home)
        backend = selected or requested or (installed[0] if installed else 'cpu')
        props = unit_properties(path, allow_missing=True)
        if props.get('LoadState') == 'loaded':
            if selected is None or props.get('NeedDaemonReload') != 'no':
                raise LiveProblem('externally-managed-unit')
            enabled = props.get('UnitFileState') == 'enabled'
            running = props.get('ActiveState') == 'active'
        socket_directory(home)
    except LiveProblem as exc:
        problem = str(exc)
    except (ValueError, OSError, RuntimeError):
        problem = 'unsafe-path'
    compatible = supported(backend)
    if not problem:
        if not compatible:
            problem = 'unsupported'
        elif not running and available < MIN_MEMORY_MIB:
            problem = 'low-memory'
        elif backend not in installed:
            required = provision.BACKEND_DISK_MIB if installed else provision.FRESH_DISK_MIB
            if free < required:
                problem = 'low-disk'
    result = dict(installed=backend in installed, backends=list(installed), enabled=enabled, running=running, backend=backend,
                  supported=compatible or (backend == 'vulkan' and supported('cpu')), availableMiB=available, freeMiB=free)
    result['model'] = dict(DEFAULT_MODEL.describe(), runtime='llama.cpp', build=provision.RELEASE_ROOT)
    result.update(progress)
    if problem:
        result['problem'] = problem
    return result


def preflight(home, backend, *, check_memory=True):
    if backend not in provision.installed_backends(home / 'voice/live-v1'):
        raise LiveProblem('not-installed')
    if not supported(backend):
        raise LiveProblem('unsupported')
    if check_memory and available_memory() < MIN_MEMORY_MIB:
        raise LiveProblem('low-memory')
    socket_directory(home)


def manage(home, action, requested=None):
    path = unit_path()
    props = unit_properties(path, allow_missing=action == 'enable')
    selected = unit_backend(path, home)
    if props['LoadState'] == 'loaded' and selected is None:
        raise LiveProblem('externally-managed-unit')
    if action == 'enable':
        preflight(home, requested, check_memory=props.get('ActiveState') != 'active')
        if selected is None:
            unit_directories(path, create=True)
            provision.atomic_file(path, unit(home, requested), replace=False)
        elif selected != requested:
            provision.atomic_file(path, unit(home, requested))
        ctl('daemon-reload')
        props = unit_properties(path, allow_missing=False)
        selected = unit_backend(path, home)
        if selected != requested or props.get('NeedDaemonReload') != 'no':
            raise LiveProblem('externally-managed-unit')
        ctl('enable', NAME)
        # enable reloads the manager; check again before activating the unit.
        props = unit_properties(path, allow_missing=False)
        if unit_backend(path, home) != requested or props.get('NeedDaemonReload') != 'no':
            raise LiveProblem('externally-managed-unit')
        ctl('restart', NAME)
        return
    if props.get('NeedDaemonReload') != 'no':
        raise LiveProblem('externally-managed-unit')
    if action in ('start', 'restart'):
        preflight(home, selected, check_memory=props.get('ActiveState') != 'active')
    if action == 'disable':
        ctl('disable', '--now', NAME)
    else:
        ctl(action, NAME)


def sandbox(home, backend, directory):
    root = home / 'voice/live-v1'
    code = Path(__file__).resolve().parent
    command = [BWRAP, '--unshare-all', '--unshare-user', '--disable-userns', '--cap-drop', 'ALL',
               '--die-with-parent', '--new-session',
               '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp',
               '--setenv', 'LIVE_BACKEND', backend, '--setenv', 'LD_LIBRARY_PATH', '/models/bin',
               '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
               '--symlink', 'usr/lib64', '/lib64', '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
               '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chdir', '/tmp']
    if backend == 'vulkan':
        command.extend(['--ro-bind', '/sys', '/sys', '--dev-bind', RENDER, RENDER,
                        '--setenv', 'VK_DRIVER_FILES', RADEON])
    command.extend(['--ro-bind', str(root), '/models', '--ro-bind', str(root / 'bin' / backend), '/models/bin'])
    for name in ('live_agent.py', 'live_inference.py', 'live_llama.py', 'live_models.py'):
        command.extend(['--ro-bind', str(code / name), '/agent/' + name])
    command.extend(['--bind', str(directory), '/run/live',
                    '/models/env/bin/python', '-I', '-B', '/agent/live_agent.py', 'serve'])
    return command


def run(home, backend):
    preflight(home, backend)
    directory = socket_directory(home, create=True)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    result = subprocess.run(sandbox(home, backend, directory), env=provision.ENV, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    if result.returncode != 0:
        raise LiveProblem('runtime-failed')


def dispatch(args):
    if len(args) not in (2, 3) or os.getuid() == 0:
        raise LiveProblem('invalid-request')
    action, raw_home = args[:2]
    backend = args[2] if len(args) == 3 else None
    if action not in ('status', 'install', 'enable', 'start', 'stop', 'restart', 'disable', 'run'):
        raise LiveProblem('invalid-request')
    if (not raw_home.startswith('/') or any(ord(c) < 32 for c in raw_home)
            or (backend is not None and backend not in provision.BINARIES)
            or (action == 'enable' and backend is None)):
        raise LiveProblem('invalid-request')
    home = Path(raw_home)
    if action == 'status':
        return status(home, backend)
    validate_home(home)
    if action == 'run':
        run(home, backend or 'cpu')
    else:
        voice = provision.directory(home / 'voice', create=True)
        with provision.operation_lock(voice):
            if action == 'install':
                backend = backend or 'cpu'
                if not supported(backend):
                    raise LiveProblem('unsupported')
                provision.install(voice, backend)
            else:
                manage(home, action, backend)
    return {'ok': True}


def main(args):
    os.umask(0o077)
    try:
        result = dispatch(args)
        code = 0
    except LiveProblem as exc:
        result, code = {'problem': str(exc)}, 1
    except KeyboardInterrupt:
        result, code = {'problem': 'interrupted'}, 1
    except (OSError, ValueError, EOFError, RuntimeError, subprocess.SubprocessError, tarfile.TarError):
        result, code = {'problem': 'operation-failed'}, 1
    print(json.dumps(result, separators=(',', ':')))
    return code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))

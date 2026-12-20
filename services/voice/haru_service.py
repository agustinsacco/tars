"""Manage a single opt-in user service. Never adopt or modify an operator's unit."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import haru
from voice_unit import quoted

NAME = 'tars-realtime.service'


def unit(home):
    script = Path(__file__).resolve().with_name('haru.py')
    return f'''# Managed by TARS Realtime
[Unit]
Description=TARS local realtime audio
After=crucible.service tars-voice.service
StartLimitIntervalSec=600
StartLimitBurst=3

[Service]
Type=simple
ExecStart=/usr/bin/python3 -I -B {quoted(script)} run {quoted(home)}
UMask=0077
MemoryMax=15G
MemorySwapMax=0
Restart=on-failure
RestartSec=90
TimeoutStopSec=15

[Install]
WantedBy=default.target
'''


def ctl(*args):
    return subprocess.run(['/usr/bin/systemctl', '--user', '--no-ask-password', '--no-pager', *args],
                          text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          timeout=35, check=True).stdout.strip()


def manage(home, action):
    if action not in ('enable', 'disable', 'start', 'stop', 'restart'):
        raise ValueError('Unknown realtime operation.')
    path = Path.home() / '.config/systemd/user' / NAME
    content = unit(home)
    props = dict(line.split('=', 1) for line in ctl('show', '--property=FragmentPath,DropInPaths,LoadState', NAME).splitlines() if '=' in line)
    if props.get('DropInPaths') or props.get('FragmentPath') not in ('', str(path)):
        raise ValueError('Existing realtime service is externally managed.')
    if action == 'enable' and props.get('LoadState') == 'not-found' and not os.path.lexists(path):
        haru.check(home)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', encoding='utf8') as target:
            target.write(content)
            target.flush()
            os.fsync(target.fileno())
            os.link(target.name, path)
    if (path.is_symlink() or not path.is_file() or path.stat().st_uid != os.getuid()
            or path.stat().st_mode & 0o022 or path.stat().st_size > 8192 or path.read_bytes() != content.encode()):
        raise ValueError('No matching managed service. Use enable --yes after installing the runtime.')
    if action == 'enable':
        ctl('daemon-reload')
    if ctl('show', '--property=FragmentPath', '--value', NAME) != str(path):
        raise ValueError('Realtime service path mismatch.')
    if action in ('enable', 'disable'):
        ctl(action, '--now', NAME)
    else:
        ctl(action, NAME)
    print('Service command accepted. Check readiness with tars voice realtime status.')


if __name__ == '__main__':
    os.umask(0o077)
    try:
        if len(sys.argv) != 3 or os.getuid() == 0:
            raise ValueError('Run as the TARS owner.')
        manage(Path(sys.argv[2]), sys.argv[1])
    except ValueError as error:
        sys.exit(str(error))
    except (OSError, subprocess.SubprocessError):
        sys.exit('Realtime service unavailable. Check the systemd user manager and local installation.')

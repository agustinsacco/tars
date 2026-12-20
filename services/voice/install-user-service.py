"""Install the optional Linux voice service for the current user after model qualification."""
import argparse
import os
from pathlib import Path
import subprocess

from voice_unit import unit


def main():
    root = Path.home() / '.local/share/tars-voice'
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--home', type=Path, default=Path.home() / '.tars')
    parser.add_argument('--runtime', type=Path, default=root / 'runtime')
    parser.add_argument('--models', type=Path, default=root / 'models')
    parser.add_argument('--profile', choices=['cpu', 'qwen-cpu', 'qwen-rocm'], required=True)
    parser.add_argument('--piper-voice', default='en_US-lessac-medium.onnx')
    parser.add_argument('--cpu-threads', type=int, default=5)
    parser.add_argument('--apply', action='store_true', help='Create a new unit and start the service')
    args = parser.parse_args()
    content = unit(args.home.resolve(), args.runtime.resolve(), args.models.resolve(),
                   args.profile, args.piper_voice, args.cpu_threads)
    if not args.apply:
        print(content, end='')
        return
    if os.getuid() == 0:
        parser.error('Run as the unprivileged TARS owner')
    if not (args.runtime / args.profile).is_dir() or not args.models.is_dir():
        parser.error('Stage the speech runtime and models first')
    if not args.home.is_dir() or (args.home / 'voice/sidecar.sock').exists():
        parser.error('Check the TARS home and stop any existing speech service first')
    dest = Path.home() / '.config/systemd/user/tars-voice.service'
    os.umask(0o077)
    dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with dest.open('x', encoding='utf-8') as output:
        output.write(content)
    subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
    subprocess.run(['systemctl', '--user', 'enable', '--now', dest.name], check=True)
    print('Unit installed. Check the local health endpoint after the models warm up.')


if __name__ == '__main__':
    main()

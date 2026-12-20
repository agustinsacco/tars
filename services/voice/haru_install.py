"""Build the pinned, unofficial Strix Halo Haru fork in a disposable network namespace."""

from hashlib import sha256
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path.home() / '.local/share/tars-voice/haru-3eafc24'
REVISION = '3eafc2440bb0794ab62c48ebe47116bd95ea5c49'
SOURCE = '4722e8d0c1172024a275849f6d4888101e4074ab1024be8b533d8dda68dcf547'
WEIGHTS = '3b052836e4168681bdcd366ab0c2424abe1cb2e2'
MODEL = '1fcecab82259ba0f6fa2c229f35f56700d8fd3e6fcceaba102dae0879cc79123'


def download(path, url, expected, max_bytes):
    subprocess.run(['/usr/bin/curl', '-q', '--fail', '--silent', '--show-error', '--location',
                    '--proto', '=https', '--proto-redir', '=https', '--max-time', '3600',
                    '--retry', '2', '--max-filesize', str(max_bytes), '--output', str(path), url], check=True)
    digest = sha256()
    with path.open('rb') as stream:
        while block := stream.read(4 * 1024 * 1024):
            digest.update(block)
    if digest.hexdigest() != expected:
        raise ValueError('Download checksum mismatch.')


def build(stage, target, compiler):
    folder = stage / target
    folder.mkdir()
    sandbox = ['/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session',
               '--ro-bind', '/usr', '/usr', '--ro-bind', '/opt/rocm-7.2.4', '/opt/rocm-7.2.4',
               '--symlink', 'rocm-7.2.4', '/opt/rocm', '--symlink', 'usr/bin', '/bin',
               '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
               '--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache', '--proc', '/proc', '--dev', '/dev',
               '--tmpfs', '/tmp', '--ro-bind', str(stage / 'src'), '/src', '--bind', str(folder), '/build',
               '--chdir', '/build', '--clearenv', '--setenv', 'PATH', '/opt/rocm/bin:/usr/bin:/bin',
               '--setenv', 'HOME', '/tmp', '--setenv', 'ROCM_PATH', '/opt/rocm',
               '--setenv', 'LD_LIBRARY_PATH', '/opt/rocm/lib']
    subprocess.run(sandbox + ['cmake', '-S', '/src', '-B', '/build', '-DCMAKE_BUILD_TYPE=Release',
                              '-DRAD_WITH_HIP=ON', '-DRAD_GPU_TARGETS=gfx1151', '-DRAD_BUILD_TESTS=OFF',
                              '-DCMAKE_PREFIX_PATH=/opt/rocm', '-DCMAKE_CXX_COMPILER=' + compiler], check=True)
    targets = ['radiance', 'haru'] if target == 'clang' else ['libhalo']
    subprocess.run(sandbox + ['cmake', '--build', '/build', '-j3', '--target', *targets], check=True)


def main():
    if sys.argv[1:] != ['--yes'] or os.getuid() == 0:
        raise ValueError('Review the Haru installation instructions and explicitly consent first.')
    if ROOT.exists() or ROOT.is_symlink():
        raise ValueError('Haru installation already exists. It will not be overwritten.')
    if not Path('/opt/rocm-7.2.4/bin/hipcc').exists():
        raise ValueError('This build requires ROCm 7.2.4.')
    ROOT.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if shutil.disk_usage(ROOT.parent).free < 14 * (1 << 30):
        raise ValueError('Reserve at least 14 GiB of free disk.')
    with tempfile.TemporaryDirectory(dir=ROOT.parent) as temp:
        stage = Path(temp)
        source = stage / 'src'
        source.mkdir()
        download(stage / 'source.tgz', f'https://codeload.github.com/jsaigou/radiance-strix/tar.gz/{REVISION}',
                 SOURCE, 128 << 20)
        subprocess.run(['/usr/bin/tar', '-xzf', str(stage / 'source.tgz'), '--no-same-owner',
                        '--strip-components=1', '-C', str(source)], check=True)
        # Ubuntu 24.04 uses the pre-61 libavformat write callback signature.
        mp4 = source / 'core/mm/mp4.cpp'
        if sha256(mp4.read_bytes()).hexdigest() != 'f5145ff91647d3d8ace1f1c030fc7b8def915b7869affbd11f3224189d8c499c':
            raise ValueError('Unexpected media adapter.')
        original = 'int mem_write(void* op, const uint8_t* buf, int n) {'
        mp4.write_text(mp4.read_text().replace(original, '#if LIBAVFORMAT_VERSION_MAJOR < 61\n' +
                                               original.replace('const ', '') + '\n#else\n' + original + '\n#endif'))
        build(stage, 'build', '/usr/bin/g++')
        build(stage, 'clang', '/opt/rocm/llvm/bin/clang++')
        kernel = 'radiance_home/kernels/libhalo.so'
        shutil.copy2(stage / 'build' / kernel, stage / 'clang' / kernel)
        download(stage / 'haru.rad', f'https://huggingface.co/jsaigou/Haru-4B-bf16-radiance/resolve/{WEIGHTS}/haru-bf16.rad',
                 MODEL, 11 << 30)
        ROOT.mkdir(mode=0o700)
        for name in ('clang', 'haru.rad'):
            (stage / name).rename(ROOT / name)
    print('Haru files installed. No model loaded. Check memory before starting the lab.')


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except ValueError as error:
        sys.exit(str(error))
    except (OSError, subprocess.SubprocessError):
        sys.exit('Haru installation failed. Check pinned dependencies and build output.')

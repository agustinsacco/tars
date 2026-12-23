import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parent)]
import live_install as installer
from live_fixture import FIXTURE_MODEL


def archive(path, entries, mode='w:gz'):
    with tarfile.open(path, mode) as tar:
        for name, content in entries:
            item = tarfile.TarInfo(name)
            item.mode = 0o7777
            if isinstance(content, str):
                item.type = tarfile.SYMTYPE
                item.linkname = content
                tar.addfile(item)
            else:
                item.size = len(content)
                tar.addfile(item, io.BytesIO(content))


def asset(path):
    content = path.read_bytes()
    return installer.Asset('https://example.invalid/' + path.name, hashlib.sha256(content).hexdigest(), len(content))


class LiveInstallTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.voice = Path(temporary.name)
        self.cache = self.voice / 'live-cache'
        self.cache.mkdir(mode=0o700)
        umask = os.umask(0o077)
        self.addCleanup(os.umask, umask)

    def staged_assets(self):
        (self.cache / FIXTURE_MODEL.artifact.name).write_bytes(b'model')
        nemotron = self.cache / 'nemotron.tar.bz2'
        archive(nemotron, [('nemotron/' + name, b'network') for name in installer.ASR_FILES], 'w:bz2')
        wheel = self.cache / 'numpy.whl'
        wheel.write_bytes(b'synthetic wheel')
        binaries = {}
        for backend in ('cpu', 'vulkan'):
            binary = self.cache / (backend + '.tar.gz')
            archive(binary, [('llama-b13526/llama-server', backend.encode()),
                             ('llama-b13526/libggml.so.1.2.3', b'elf'),
                             ('llama-b13526/libggml.so.1', 'libggml.so.1.2.3'),
                             ('llama-b13526/libggml.so', 'libggml.so.1')])
            binaries[backend] = asset(binary)
        return dict(NEMOTRON=asset(nemotron), BINARIES=binaries,
                    WHEELS={'numpy==2.2.6': asset(wheel)}, FRESH_DISK_MIB=0, BACKEND_DISK_MIB=0)

    @staticmethod
    def synthetic_env(folder, _):
        (folder / 'bin').mkdir(mode=0o700, parents=True)
        (folder / 'pyvenv.cfg').write_text('home = /usr/bin\n')
        executable = folder / 'bin/python'
        executable.write_bytes(b'python')
        executable.chmod(0o700)

    def test_verified_offline_install_is_atomic_idempotent_and_backend_local(self):
        root = self.voice / 'live-v1'
        with patch.multiple(installer, **self.staged_assets()), patch.object(installer, 'build_env') as env, \
                patch.object(installer.subprocess, 'Popen') as network:
            def build(folder, downloads):
                self.assertFalse(root.exists(), 'incomplete runtime became visible')
                self.synthetic_env(folder, downloads)

            env.side_effect = build
            installer.install(self.voice, 'cpu', profile=FIXTURE_MODEL)
            self.assertEqual(installer.installed_backends(root, profile=FIXTURE_MODEL), ('cpu',))
            with self.assertRaisesRegex(installer.LiveProblem, '^invalid-installation$'):
                installer.installed_backends(root)  # The production model is not installed.
            marker = (root / FIXTURE_MODEL.artifact.name).stat().st_ino
            installer.install(self.voice, 'cpu', profile=FIXTURE_MODEL)
            installer.install(self.voice, 'vulkan', profile=FIXTURE_MODEL)
            self.assertEqual(installer.installed_backends(root, profile=FIXTURE_MODEL), ('cpu', 'vulkan'))
            self.assertEqual((root / FIXTURE_MODEL.artifact.name).stat().st_ino, marker)
            self.assertEqual((root / 'bin/vulkan/llama-server').read_bytes(), b'vulkan')
            self.assertEqual((root / 'bin/cpu/libggml.so').read_bytes(), b'elf')
            self.assertEqual((root / 'bin/cpu/llama-server').stat().st_mode & 0o7777, 0o700)
            self.assertEqual((root / 'asr/tokens.txt').stat().st_mode & 0o7777, 0o600)
            progress_file = self.voice / 'live-progress.json'
            progress = json.loads(progress_file.read_text())
            self.assertEqual(progress, dict(stage='idle', received=installer.BINARIES['vulkan'].size,
                                            total=installer.BINARIES['vulkan'].size))
            self.assertEqual(progress_file.stat().st_mode & 0o777, 0o600)
            env.assert_called_once()
            network.assert_not_called()
        self.assertEqual(list(self.voice.glob('.live-stage-*')), [])

    def test_invalid_cache_or_failed_provision_never_publishes(self):
        settings = self.staged_assets()
        stage = self.cache / FIXTURE_MODEL.artifact.name
        stage.write_bytes(b'wrong')
        with patch.multiple(installer, **settings), patch.object(installer.subprocess, 'Popen') as network:
            with self.assertRaisesRegex(installer.LiveProblem, '^asset-verification-failed$'):
                installer.install(self.voice, 'cpu', profile=FIXTURE_MODEL)
            self.assertFalse((self.voice / 'live-v1').exists())
            self.assertEqual(json.loads((self.voice / 'live-progress.json').read_text())['stage'], 'failed')
            stage.unlink()
            stage.symlink_to(self.cache / 'numpy.whl')
            with self.assertRaises(OSError):
                installer.install(self.voice, 'cpu', profile=FIXTURE_MODEL)
            self.assertFalse((self.voice / 'live-v1').exists())
            stage.unlink()
            stage.write_bytes(b'model')
            with patch.object(installer, 'build_env', side_effect=subprocess.CalledProcessError(1, ['private'])):
                with self.assertRaises(subprocess.CalledProcessError):
                    installer.install(self.voice, 'cpu', profile=FIXTURE_MODEL)
            self.assertFalse((self.voice / 'live-v1').exists())
            self.assertEqual(list(self.voice.glob('.live-stage-*')), [])
            network.assert_not_called()

    def test_resume_rechecks_previous_download_and_recovers_live_progress(self):
        settings = self.staged_assets()
        model = FIXTURE_MODEL.artifact
        progress = installer.Progress(self.voice, (model,))
        progress.write('downloading')
        with installer.operation_lock(self.voice):
            self.assertEqual(installer.pending_install(self.voice)['stage'], 'downloading')
        self.assertEqual(installer.pending_install(self.voice), {'problem': 'interrupted'})
        resume = installer.directory(self.voice / 'live-resume', create=True)
        saved = resume / model.name
        (self.cache / model.name).rename(saved)
        with patch.multiple(installer, **settings), patch.object(installer.subprocess, 'Popen') as network, \
                patch.object(installer, 'build_env', side_effect=self.synthetic_env):
            saved.write_bytes(b'wrong')
            with self.assertRaisesRegex(installer.LiveProblem, 'asset-verification-failed'):
                installer.install(self.voice, 'cpu', profile=FIXTURE_MODEL)
            saved.write_bytes(b'model')
            installer.install(self.voice, 'cpu', profile=FIXTURE_MODEL)
            network.assert_not_called()
            self.assertFalse(saved.exists())
            self.assertEqual(installer.pending_install(self.voice), {})

    def test_archive_rejects_escape_cycle_duplicate_and_missing_files(self):
        seeds = [('release/llama-server', b'exe')]
        cases = [
            [('release/../escape', b'bad')],
            [('/release/libescape.so', b'bad')],
            [('release/libunsafe.so', '/tmp/input')],
            [('release/libcycle.so', 'libcycle.so.1'), ('release/libcycle.so.1', 'libcycle.so')],
            [('release/libmissing.so', 'libmissing.so.1')],
            [('release/llama-server', b'duplicate')],
        ]
        for number, entries in enumerate(cases):
            with self.subTest(entries=entries):
                bundle = self.voice / 'test.tgz'
                archive(bundle, seeds + entries)
                with self.assertRaisesRegex(installer.LiveProblem, '^invalid-archive$'):
                    installer.extract(bundle, self.voice / f'out-{number}', 'release', asr=False)
        archive(bundle, [('release/other.txt', b'not ASR')])
        with self.assertRaisesRegex(installer.LiveProblem, '^invalid-archive$'):
            installer.extract(bundle, self.voice / 'asr', 'release', asr=True)
        self.assertFalse((self.voice / 'escape').exists())

    def test_download_limits_exact_hash_size_https_and_total_time(self):
        source = self.cache / 'asset.bin'
        source.write_bytes(b'123')
        pinned = asset(source)
        source.unlink()
        with patch.object(installer.subprocess, 'Popen') as command:
            fetch = command.return_value.__enter__.return_value
            fetch.stdout = io.BytesIO(b'123')
            fetch.wait.return_value = fetch.poll.return_value = 0
            progress = installer.Progress(self.voice, [pinned])
            self.assertEqual(installer.obtain(pinned, self.cache, self.voice, progress).read_bytes(), b'123')
            flags = command.call_args.args[0]
            for flag, value in [('--proto', '=https'), ('--proto-redir', '=https'),
                                ('--max-filesize', '3'), ('--max-time', '1800')]:
                self.assertEqual(flags[flags.index(flag) + 1], value)
            self.assertEqual(command.call_args.kwargs['env'], installer.ENV)
        too_large = self.voice / 'too-large'
        with self.assertRaisesRegex(installer.LiveProblem, '^asset-verification-failed$'):
            installer.copy_verified(io.BytesIO(b'1234'), too_large, pinned, progress)
        self.assertEqual(too_large.stat().st_size, 0)

    def test_guards_disk_and_serializes_operations_without_following_links(self):
        with patch.object(installer.shutil, 'disk_usage', return_value=type('Disk', (), {'free': 0})()):
            with self.assertRaisesRegex(installer.LiveProblem, '^low-disk$'):
                installer.install(self.voice, 'cpu')
        with installer.operation_lock(self.voice):
            with self.assertRaisesRegex(installer.LiveProblem, '^busy$'), installer.operation_lock(self.voice):
                self.fail('concurrent installer was admitted')
        lock = self.voice / 'live-operation.lock'
        lock.unlink()
        lock.symlink_to(self.cache)
        with self.assertRaises(OSError), installer.operation_lock(self.voice):
            self.fail('symlink lock was admitted')

    def test_pip_is_local_binary_only_and_requires_hashes(self):
        env = self.voice / 'env'
        (env / 'bin').mkdir(parents=True)
        interpreter = env / 'bin/python'
        interpreter.touch(mode=0o755)
        with patch.object(installer.subprocess, 'run') as run:
            installer.build_env(env, self.cache)
        self.assertIn('--copies', run.call_args_list[0].args[0])
        command = run.call_args_list[1].args[0]
        for flag in ('--isolated', '--no-index', '--no-deps', '--only-binary=:all:', '--require-hashes'):
            self.assertIn(flag, command)
        self.assertEqual(interpreter.stat().st_mode & 0o777, 0o700)
        requirements = (self.cache / 'requirements.txt').read_text().splitlines()
        self.assertEqual(requirements, [name + ' --hash=sha256:' + wheel.digest
                                        for name, wheel in installer.WHEELS.items()])


if __name__ == '__main__':
    unittest.main()

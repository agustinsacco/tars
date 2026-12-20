import contextlib
import fcntl
from hashlib import sha256
import io
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import manage
import provision
from voice_protocol import asr_pcm, output_wav


class ProvisionTests(unittest.TestCase):
    def test_atomic_download_reuse_and_integrity(self):
        with tempfile.TemporaryDirectory() as root, patch('provision.urllib.request.urlopen') as fetch:
            target = Path(root) / 'model.bin'
            source = ('https://example.invalid/model', 4, sha256(b'good').hexdigest())
            for bad in (b'evil', b'good!', b'bad'):
                fetch.return_value = io.BytesIO(bad)
                with self.assertRaises(provision.VerificationError):
                    provision.download(target, *source)
                self.assertEqual(list(Path(root).iterdir()), [])
            target.with_suffix('.bin.part').write_bytes(b'interrupted')
            fetch.return_value = io.BytesIO(b'good')
            provision.download(target, *source)
            fetch.reset_mock()
            provision.download(target, *source)
            target.write_bytes(b'other')
            with self.assertRaises(provision.VerificationError):
                provision.download(target, *source)
            self.assertEqual(target.read_bytes(), b'other')
            fetch.assert_not_called()

    def test_install_runtime_is_private_hash_locked_and_safe_to_retry(self):
        with tempfile.TemporaryDirectory() as root, patch('provision.download'), patch('provision.subprocess.run') as run:
            path = Path(root)
            def install(cmd, **options):
                if 'venv' in cmd:
                    (cmd[-1] / 'bin').mkdir(parents=True)
                    (cmd[-1] / 'bin/python').touch()
                self.assertEqual(set(options['env']), {'HOME', 'PATH', 'PIP_CONFIG_FILE'})
                self.assertTrue(options['check'])
                self.assertLessEqual(options['timeout'], 900)
            run.side_effect = install
            (path / 'runtime.part').mkdir()
            provision.install_runtime(path)
            provision.install_runtime(path)
            self.assertEqual(run.call_count, 3)
            self.assertIn('--require-hashes', run.call_args_list[1].args[0])
            self.assertIn('--only-binary=:all:', run.call_args_list[1].args[0])
            self.assertFalse((path / 'runtime.part').exists())


class ManagementTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.home = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.dict(os.environ, {'HOME': str(self.home)}))
        self.manager = manage.Manager(self.home)
        self.manager.voice.mkdir(mode=0o700)
        self.ctl = stack.enter_context(patch('manage.systemctl', return_value={'LoadState': 'not-found'}))
        self.healthy = stack.enter_context(patch('manage.healthy', return_value=False))
        self.spawn = stack.enter_context(patch('manage.subprocess.Popen'))
        self.install = stack.enter_context(patch('manage.provision'))
        stack.enter_context(patch('manage.platform.machine', return_value='x86_64'))
        stack.enter_context(patch('manage.platform.libc_ver', return_value=('glibc', '2.31')))
        stack.enter_context(patch('manage.sys.version_info', (3, 11)))

    def controls(self):
        return [entry for entry in self.ctl.call_args_list if not entry.kwargs.get('inspect')]

    def test_fresh_install_reuses_unit_after_interruption_and_stop_disables_only_managed(self):
        self.assertEqual(self.manager.dispatch('status')['service'], 'none')
        self.assertEqual(self.manager.dispatch('start')['step'], 'missing')
        self.assertTrue(self.manager.dispatch('setup')['busy'])
        self.spawn.assert_called_once()
        self.assertTrue(self.spawn.call_args.kwargs['pass_fds'])
        self.assertTrue(self.spawn.call_args.kwargs['start_new_session'])
        self.assertEqual(self.manager.dispatch('status')['step'], 'interrupted')
        self.healthy.return_value = True
        self.manager.work('setup')
        self.install.assert_called_once()
        original = self.manager.unit.stat().st_ino
        self.assertEqual(self.manager.dispatch('status')['service'], 'managed')
        self.assertIn('RestrictAddressFamilies=AF_UNIX', self.manager.unit.read_text())
        self.manager.work('setup')
        self.install.assert_called_once()
        self.assertEqual(self.manager.unit.stat().st_ino, original)
        self.assertIn(call('enable', manage.UNIT), self.controls())
        self.assertIn(call('start', manage.UNIT), self.controls())
        self.manager.work('stop')
        self.assertEqual(self.controls()[-1], call('disable', '--now', manage.UNIT))

    def test_external_unit_is_never_written_enabled_or_disabled(self):
        self.manager.unit.parent.mkdir(parents=True)
        self.manager.unit.write_text('Existing operator service')
        self.ctl.return_value = {'LoadState': 'loaded', 'ActiveState': 'active', 'UnitFileState': 'enabled'}
        self.healthy.return_value = True
        status = self.manager.dispatch('status')
        self.assertEqual(status['service'], 'external')
        self.assertTrue(status['autostart'] and status['running'] and status['ready'])
        self.assertEqual(self.manager.dispatch('setup')['step'], 'conflict')
        self.spawn.assert_not_called()
        for action in ('start', 'restart', 'stop'):
            self.manager.work(action)
        self.assertEqual(self.controls(), [call(action, manage.UNIT) for action in ('start', 'restart', 'stop')])
        self.assertEqual(self.manager.unit.read_text(), 'Existing operator service')
        self.install.assert_not_called()

    def test_racing_or_foreign_service_is_not_clobbered(self):
        def conflict(*args):
            self.manager.unit.parent.mkdir(parents=True)
            self.manager.unit.write_text('Other unit')
        self.install.side_effect = conflict
        self.manager.work('setup')
        self.assertEqual(self.manager.dispatch('status')['step'], 'conflict')
        with self.assertRaises(FileExistsError):
            self.manager.publish()
        self.assertEqual(self.manager.unit.read_text(), 'Other unit')
        self.manager.unit.write_text(manage.MARKER + 'different home')
        self.assertEqual(self.manager.dispatch('restart')['step'], 'conflict')
        self.assertEqual(self.controls(), [])

    def test_cross_process_lock_and_progress_survive_new_manager(self):
        with self.manager.lock.open('w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.manager.save('setup', 'whisper')
            for command in ('status', 'setup', 'restart', 'stop'):
                status = manage.Manager(self.home).dispatch(command)
                self.assertEqual(status['step'], 'whisper')
                self.assertTrue(status['busy'])
        self.spawn.assert_not_called()
        self.assertEqual(self.manager.dispatch('status')['step'], 'interrupted')
        self.assertTrue(self.manager.dispatch('setup')['busy'])

    def test_no_user_manager_or_private_folder_and_sanitized_failure(self):
        self.ctl.return_value = {}
        self.assertEqual(self.manager.dispatch('setup')['step'], 'manager')
        self.ctl.return_value = {'LoadState': 'not-found'}
        self.install.side_effect = OSError('private diagnostic')
        self.manager.work('setup')
        self.assertNotIn('private diagnostic', self.manager.state.read_text())
        self.manager.voice.chmod(0o755)
        self.assertEqual(self.manager.dispatch('setup')['step'], 'private')
        self.spawn.assert_not_called()

    def test_synthetic_test_resamples_and_never_persists_media_or_text(self):
        wav = output_wav(b'\x01\x00' * 22050, 22050)
        with patch('manage.request', side_effect=[wav, b'{"text":"private transcript"}']) as request:
            self.manager.work('test')
            self.assertEqual(len(asr_pcm(request.call_args.args[2])), 32000)
            self.assertEqual(self.manager.dispatch('status')['step'], 'tested')
            self.assertNotIn('private', self.manager.state.read_text())
        with patch('manage.request', side_effect=[wav, b'{"text":""}']):
            self.manager.work('test')
            self.assertEqual(self.manager.dispatch('status')['step'], 'test-error')

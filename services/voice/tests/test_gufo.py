import contextlib
import fcntl
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import gufo
import gufo_models


class GufoModelTests(unittest.TestCase):
    def test_render_device_requires_rootless_gfx1151_and_the_matching_render_node(self):
        with tempfile.TemporaryDirectory() as root, patch('gufo.platform.machine', return_value='x86_64'), \
                patch('gufo.os.getuid', return_value=1000) as uid, patch('gufo.os.access', return_value=True) as access, \
                patch('gufo.Path.glob') as nodes:
            properties = Path(root) / 'properties'
            nodes.return_value = [properties]
            properties.write_text('gfx_target_version 110500\ndrm_render_minor 128\n')
            self.assertIsNone(gufo.render_device())
            properties.write_text('gfx_target_version 110501\ndrm_render_minor 129\n')
            self.assertEqual(gufo.render_device(), '/dev/dri/renderD129')
            access.assert_called_with('/dev/dri/renderD129', os.R_OK | os.W_OK)
            uid.return_value = 0
            self.assertIsNone(gufo.render_device())

    def test_install_verifies_before_publication_and_load_never_downloads(self):
        files = [('speech_tokenizer/test', 4, sha256(b'good').hexdigest())]
        with tempfile.TemporaryDirectory() as root, patch.dict(gufo.MODELS, {'custom': ('CustomVoice', 'pin', files)}), \
                patch('gufo_models.urllib.request.build_opener') as opener:
            folder = Path(root) / 'custom'
            target = folder / files[0][0]
            fetch = opener.return_value.open
            for contents in (b'bad', b'evil', b'good!'):
                fetch.return_value = io.BytesIO(contents)
                with self.assertRaises(gufo.VerificationError):
                    gufo.prepare(folder, 'custom', install=True)
                self.assertEqual(list(target.parent.iterdir()), [])
            fetch.return_value = io.BytesIO(b'good')
            gufo.prepare(folder, 'custom', install=True)
            fetch.assert_called_with('https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice/resolve/pin/speech_tokenizer/test', timeout=60)
            self.assertTrue(gufo.present(folder, 'custom'))
            opener.reset_mock()
            gufo.prepare(folder, 'custom', install=False)
            target.write_bytes(b'evil')
            with self.assertRaises(gufo.VerificationError):
                gufo.prepare(folder, 'custom', install=False)
            target.unlink()
            with self.assertRaises(gufo.VerificationError):
                gufo.prepare(folder, 'custom', install=False)
            opener.assert_not_called()
            target.symlink_to(Path(root) / 'unrelated')
            with self.assertRaises(gufo.VerificationError):
                gufo.prepare(folder, 'custom', install=True)
            self.assertFalse((Path(root) / 'unrelated').exists())

    def test_hub_redirects_cannot_select_an_arbitrary_or_insecure_endpoint(self):
        for url in ('http://huggingface.co/file', 'https://huggingface.co.evil.test/file',
                    'https://127.0.0.1/file', 'https://user@cdn.hf.co/file', 'https://cdn.hf.co:8080/file'):
            with self.assertRaises(gufo.VerificationError):
                gufo_models.PublicHubRedirect().redirect_request(None, None, 302, '', {}, url)

    def test_only_rootless_podman_receives_the_minimal_environment(self):
        with patch.dict(os.environ, {'HF_TOKEN': 'private', 'CONTAINER_HOST': 'remote'}), \
                patch('gufo.subprocess.run') as run:
            gufo.podman('image', 'exists', gufo.IMAGE)
            self.assertEqual(run.call_args.args[0][:3], ['/usr/bin/podman', '--remote=false', '--runtime=crun'])
            self.assertEqual(set(run.call_args.kwargs['env']), {'HOME', 'PATH', 'XDG_RUNTIME_DIR'})


class GufoTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.home = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.runtime = gufo.Gufo(self.home)
        self.device = '/dev/dri/renderD128'
        self.gpu = stack.enter_context(patch('gufo.render_device', return_value=self.device))
        self.memory = stack.enter_context(patch('gufo.available_mib', return_value=16384))
        self.spawn = stack.enter_context(patch('gufo.subprocess.Popen'))
        self.podman = stack.enter_context(patch('gufo.podman'))
        self.prepare = stack.enter_context(patch('gufo.prepare'))
        self.cid = 'c' * 64
        self.info = {'Id': self.cid, 'Image': gufo.IMAGE_ID, 'State': {'Running': True, 'Pid': 456},
                     'Config': {'Labels': {gufo.LABEL: self.runtime.owner + ':custom'}, 'Cmd': gufo.SERVE}}

    def test_unsupported_host_and_nonprivate_paths_are_not_modified(self):
        self.gpu.return_value = None
        result = self.runtime.dispatch('install', 'design')
        self.assertFalse(result['supported'] or result['busy'])
        self.assertEqual(list(self.home.iterdir()), [])
        self.gpu.return_value = self.device
        (self.home / 'voice').symlink_to(self.home)
        self.assertTrue(self.runtime.dispatch('install', 'design')['failed'])
        self.spawn.assert_not_called()
        self.podman.assert_not_called()

    def test_async_operations_share_a_lock_and_report_interruption_without_leaks(self):
        queued = self.runtime.dispatch('install', 'design')
        self.assertTrue(queued['busy'])
        self.assertTrue(self.spawn.call_args.kwargs['pass_fds'])
        self.assertTrue(self.spawn.call_args.kwargs['start_new_session'])
        with self.runtime.lock.open('r') as fd:
            fcntl.flock(fd, fcntl.LOCK_EX)
            for action in ('status', 'install', 'load'):
                self.assertTrue(gufo.Gufo(self.home).dispatch(action, 'custom')['busy'])
        self.spawn.assert_called_once()
        self.assertTrue(self.runtime.dispatch('status')['failed'])
        self.podman.side_effect = OSError('private diagnostic')
        self.runtime.work('install', 'design')
        result = self.runtime.dispatch('status')
        self.assertEqual(result['message'], gufo.ERRORS['pull'])
        self.assertNotIn('diagnostic', self.runtime.state.read_text())

    def test_install_pulls_anonymously_by_digest_only_when_missing(self):
        self.runtime.private(True)
        def pull(*args, **kwargs):
            self.assertEqual(args[0], 'pull')
            self.assertRegex(args[-1], r'^ghcr\.io/gufo-org/toolboxes/gufo-runtime@sha256:[0-9a-f]{64}$')
            self.assertIn('--tls-verify=true', args)
            self.assertEqual(json.loads(Path(args[args.index('--authfile') + 1]).read_bytes()), {'auths': {}})
        self.podman.side_effect = pull
        with patch.object(self.runtime, 'image_present', side_effect=[False, True, True, True]):
            self.runtime.install('design')
            self.runtime.install('design')
        self.podman.assert_called_once()
        self.prepare.assert_called_with(self.runtime.root / 'design', 'design', install=True)

    def test_reference_is_fixed_private_pcm_and_checked_before_unloading(self):
        self.runtime.private(True)
        path = self.runtime.root / 'reference.wav'
        with patch.object(self.runtime, 'container', return_value=(self.cid, 'custom', 456)), \
                patch.object(self.runtime, 'stop') as stop:
            self.runtime.work('load', 'base')
            self.assertIn('error:reference', self.runtime.state.read_text())
            stop.assert_not_called()
        path.symlink_to(self.runtime.state)
        with self.assertRaises(gufo.Failure):
            self.runtime.reference_mount()
        path.unlink()
        with gufo.wave.open(str(path), 'wb') as out:
            out.setparams((1, 2, 24000, 0, 'NONE', 'not compressed'))
            out.writeframes(b'\\0' * 96000)
        path.chmod(0o644)
        with self.assertRaises(gufo.Failure):
            self.runtime.reference_mount()
        path.chmod(0o600)
        self.assertEqual(self.runtime.reference_mount(), ['-v', f'{path}:/reference.wav:ro'])
        self.assertEqual(gufo.serve_args('base')[-2:], ['--voice', 'local=/reference.wav'])
        self.assertEqual(gufo.serve_args('custom'), gufo.SERVE)

    def test_gpu_launch_uses_fixed_args_and_verified_container_for_stop(self):
        self.runtime.dispatch('load', 'custom')
        def podman(*args, **kwargs):
            if args[0] == 'run':
                self.runtime.cid.write_text(self.cid)
            elif args[0] == 'stop':
                self.assertEqual(args[-1], self.cid)
                self.runtime.cid.unlink()
            return subprocess.CompletedProcess(args, 0, json.dumps([self.info]))
        self.podman.side_effect = podman
        with patch('gufo.socket.socket'), patch('gufo.ready', return_value=True) as ready:
            self.runtime.work('load', 'custom')
            ready.assert_called_with(456, 'custom')
            self.assertEqual(self.runtime.dispatch('status')['active'], 'custom')
            self.runtime.work('load', 'piper')
            self.assertIsNone(self.runtime.dispatch('status')['active'])
        self.prepare.assert_called_once_with(self.runtime.root / 'custom', 'custom', install=False)
        commands = [call.args for call in self.podman.call_args_list]
        run, = [cmd for cmd in commands if cmd[0] == 'run']
        self.assertIn('--pull=never', run)
        self.assertIn('--group-add', run)
        self.assertIn('keep-groups', run)
        self.assertIn('--userns=keep-id:uid=1000,gid=1000', run)
        self.assertIn(f'{self.runtime.root}/custom:/models:ro', run)
        self.assertIn('/dev/kfd', run)
        self.assertIn(self.device, run)
        self.assertNotIn('/dev/accel', ' '.join(run))
        self.assertEqual(run[run.index('--network') + 1], 'host')
        self.assertEqual(run[run.index('--host') + 1], '127.0.0.1')
        self.assertEqual(run[run.index('--port') + 1], '17839')
        self.assertEqual(run[run.index('--served-model-name') + 1], 'tars-voice')
        self.assertIn(gufo.IMAGE, run)
        self.assertIn(('stop', '--time=10', self.cid), commands)
        self.assertNotIn('pull', [cmd[0] for cmd in commands])

    def test_startup_timeout_releases_only_verified_container_and_never_reports_active(self):
        self.runtime.dispatch('load', 'custom')
        with patch.object(self.runtime, 'container', side_effect=[None, (self.cid, 'custom', 456)]), \
                patch.object(self.runtime, 'image_present', return_value=True), patch('gufo.socket.socket'), \
                patch('gufo.ready', return_value=False), patch('gufo.time.monotonic', side_effect=[0, 151, 152]):
            self.runtime.work('load', 'custom')
        self.podman.assert_called_with('stop', '--time=10', self.cid, timeout=20)
        status = self.runtime.dispatch('status')
        self.assertIsNone(status['active'])
        self.assertEqual(status['message'], gufo.ERRORS['start'])

    def test_unload_remains_available_when_gpu_access_is_lost(self):
        self.runtime.private(True)
        self.runtime.cid.write_text(self.cid)
        self.gpu.return_value = None
        self.podman.return_value.returncode = 0
        self.podman.return_value.stdout = json.dumps([self.info])
        with patch('gufo.os.getuid', return_value=os.getuid() or 1234), patch.object(self.runtime, 'private'):
            state = self.runtime.dispatch('status')
            self.assertFalse(state['supported'])
            self.assertTrue(state['canUnload'])
            self.assertIsNone(state['active'])
            self.assertTrue(self.runtime.dispatch('load', 'piper')['busy'])
            with patch.object(self.runtime, 'stop') as stop:
                self.runtime.work('load', 'piper')
                stop.assert_called_once_with(self.cid)

    def test_unrelated_containers_cannot_be_stopped_or_advertised(self):
        self.runtime.dispatch('load', 'piper')
        self.runtime.cid.write_text(self.cid)
        self.podman.return_value.returncode = 0
        with patch('gufo.ready', return_value=True) as ready:
            for change in ({'Image': 'other'}, {'Id': 'a' * 64}, {'Config': {'Labels': {}}},
                           {'Config': {**self.info['Config'], 'Cmd': ['something-else']}}):
                self.podman.return_value.stdout = json.dumps([{**self.info, **change}])
                self.runtime.work('load', 'piper')
                result = self.runtime.dispatch('status')
                self.assertTrue(result['failed'])
                self.assertIsNone(result['active'])
            ready.assert_not_called()
        self.assertTrue(all(call.args == ('container', 'inspect', self.cid) for call in self.podman.call_args_list))

    def test_low_memory_and_corrupt_models_preserve_current_service(self):
        self.runtime.dispatch('load', 'design')
        self.runtime.cid.write_text(self.cid)
        self.podman.return_value.returncode = 0
        self.podman.return_value.stdout = json.dumps([self.info])
        with patch('gufo.ready', return_value=True):
            self.memory.return_value = 2048
            self.runtime.work('load', 'design')
            self.assertEqual(self.runtime.dispatch('status')['message'], gufo.ERRORS['memory'])
            self.prepare.assert_not_called()
            self.memory.return_value = 16384
            self.prepare.side_effect = gufo.VerificationError()
            self.runtime.work('load', 'design')
            self.assertEqual(self.runtime.dispatch('status')['active'], 'custom')
        self.assertFalse(any(call.args[0] in ('stop', 'run') for call in self.podman.call_args_list))

    def test_port_conflict_and_live_listener_pid_check(self):
        self.runtime.private(True)
        self.podman.return_value.returncode = 0
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            listener.listen()
            with patch('gufo.PORT', listener.getsockname()[1]):
                self.assertTrue(gufo.owns_listener(os.getpid()))
                self.assertFalse(gufo.ready(0, 'custom'))
                with self.assertRaisesRegex(gufo.Failure, 'conflict'):
                    self.runtime.load('custom', self.device)
        self.assertFalse(any(call.args[0] in ('stop', 'run') for call in self.podman.call_args_list))

    def test_health_requires_matching_voice_and_model_and_rejects_redirects(self):
        with patch('gufo.owns_listener', return_value=True), patch('gufo.http.client.HTTPConnection') as http:
            response = http.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"data":[{"id":"ryan","model":"tars-voice"}]}'
            self.assertTrue(gufo.ready(456, 'custom'))
            self.assertFalse(gufo.ready(456, 'design'))
            response.status = 302
            self.assertFalse(gufo.ready(456, 'custom'))
            http.assert_called_with('127.0.0.1', 17839, timeout=0.8)
            http.return_value.request.assert_called_with('GET', '/v1/audio/voices')

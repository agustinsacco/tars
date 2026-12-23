from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import ANY, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import live_service as service


class LiveServiceTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.account = Path(temporary.name)
        self.home = self.account / 'tars'
        self.home.mkdir(mode=0o700)
        owner = patch.object(service, 'owner_home', return_value=self.account)
        owner.start()
        self.addCleanup(owner.stop)
        self.path = service.unit_path()

    def props(self, *, exists=True, enabled=False, active=False, overrides='', fragment=None, reload=False):
        return (f'LoadState={"loaded" if exists else "not-found"}\n'
                f'FragmentPath={fragment if fragment is not None else self.path if exists else ""}\n'
                f'DropInPaths={overrides}\nUnitFileState={"enabled" if enabled else "disabled"}\n'
                f'ActiveState={"active" if active else "inactive"}\n'
                f'NeedDaemonReload={"yes" if reload else "no"}\n')

    def write_unit(self, backend):
        for folder in (self.account / '.config', self.account / '.config/systemd', self.path.parent):
            folder.mkdir(mode=0o700, exist_ok=True)
        self.path.write_bytes(service.unit(self.home, backend))
        self.path.chmod(0o600)

    def test_managed_unit_limits_and_quotes_path_and_backend(self):
        rendered = service.unit(Path('/tmp/test %h ${HOME}'), 'vulkan').decode()
        self.assertIn('"/tmp/test %%h $${HOME}" vulkan', rendered)
        self.assertIn('MemoryMax=14G\nMemorySwapMax=0\nLimitCORE=0', rendered)
        self.assertIn('UMask=0077', rendered)
        self.assertIn('ExecStart=/usr/bin/python3 -I -B', rendered)
        self.assertNotIn('Environment=', rendered)
        with self.assertRaises(ValueError):
            service.unit(Path('/tmp/x\nExecStart=bad'), 'cpu')

    def test_enable_switches_persistent_backend_and_restarts_exact_unit(self):
        with patch.object(service, 'ctl') as ctl, patch.object(service, 'preflight') as check:
            show = ('show', ANY, service.NAME)
            ctl.side_effect = [self.props(exists=False), '', self.props(), '', self.props(enabled=True), '']
            service.manage(self.home, 'enable', 'cpu')
            check.assert_called_with(self.home, 'cpu', check_memory=True)
            self.assertEqual(self.path.read_bytes(), service.unit(self.home, 'cpu'))
            self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
            self.assertEqual([c.args for c in ctl.call_args_list],
                             [show, ('daemon-reload',), show, ('enable', service.NAME), show,
                              ('restart', service.NAME)])
            ctl.reset_mock()
            ctl.side_effect = [self.props(enabled=True, active=True), '', self.props(enabled=True, active=True), '',
                               self.props(enabled=True, active=True), '']
            service.manage(self.home, 'enable', 'vulkan')
            check.assert_called_with(self.home, 'vulkan', check_memory=False)
            self.assertEqual(self.path.read_bytes(), service.unit(self.home, 'vulkan'))
            ctl.assert_called_with('restart', service.NAME)

    def test_never_acts_on_foreign_unit_override_symlink_or_stale_config(self):
        self.write_unit('cpu')
        for props in (self.props(fragment='/tmp/foreign'), self.props(overrides='/tmp/override'),
                      self.props(reload=True)):
            with self.subTest(props=props), patch.object(service, 'ctl', return_value=props) as ctl:
                with self.assertRaisesRegex(service.LiveProblem, '^externally-managed-unit$'):
                    service.manage(self.home, 'stop')
                self.assertEqual(ctl.call_count, 1)
        with patch.object(service, 'ctl', return_value=self.props()) as ctl:
            self.path.write_text('external content')
            with self.assertRaisesRegex(service.LiveProblem, '^externally-managed-unit$'):
                service.manage(self.home, 'disable')
            self.assertEqual(self.path.read_text(), 'external content')
            self.path.unlink()
            target = self.account / 'foreign'
            target.write_bytes(service.unit(self.home, 'cpu'))
            self.path.symlink_to(target)
            with self.assertRaisesRegex(service.LiveProblem, '^externally-managed-unit$'):
                service.manage(self.home, 'enable', 'cpu')
            self.assertTrue(self.path.is_symlink())
            self.assertEqual(ctl.call_count, 2)

    def test_stop_and_disable_do_not_require_runtime_or_memory(self):
        self.write_unit('cpu')
        with patch.object(service, 'ctl') as ctl, patch.object(service, 'preflight') as check:
            for action, last in (('stop', ('stop', service.NAME)), ('disable', ('disable', '--now', service.NAME))):
                ctl.side_effect = [self.props(active=True), '']
                service.manage(self.home, action)
                ctl.assert_called_with(*last)
            check.assert_not_called()

    def test_status_reflects_only_exact_unit_and_returns_bounded_diagnostics(self):
        self.write_unit('vulkan')
        with patch.object(service, 'available_memory', return_value=12345), \
                patch.object(service.provision, 'installed_backends', return_value=('cpu', 'vulkan')), \
                patch.object(service, 'supported', return_value=True), \
                patch.object(service.shutil, 'disk_usage', return_value=type('Disk', (), {'free': 9000 << 20})()), \
                patch.object(service, 'ctl', return_value=self.props(enabled=True, active=True)) as ctl:
            self.assertEqual(service.status(self.home, 'cpu'),
                             dict(installed=True, backends=['cpu', 'vulkan'], enabled=True, running=True, backend='vulkan', supported=True,
                                  availableMiB=12345, freeMiB=9000,
                                  model=dict(id='gemma-4-e4b-it-q4_0', quantization='Q4_0', nativeTools=True,
                                             thinking=True, maxContext=32768, minimumMiB=10240,
                                             runtime='llama.cpp', build='llama-b13526')))
            ctl.return_value = self.props(fragment='/operator/private')
            self.assertEqual(service.status(self.home, None)['problem'], 'externally-managed-unit')
            self.assertNotIn('/operator', json.dumps(service.status(self.home, None)))

    def test_bwrap_exposes_only_selected_models_and_socket_writes(self):
        socket_dir = service.socket_directory(self.home, create=True)
        self.assertEqual(socket_dir, self.home / 'data/gateway/live')
        self.assertEqual(socket_dir.stat().st_mode & 0o777, 0o700)
        for backend in ('cpu', 'vulkan'):
            args = service.sandbox(self.home, backend, socket_dir)
            for flag in ('--unshare-all', '--unshare-user', '--disable-userns', '--clearenv', '--die-with-parent'):
                self.assertIn(flag, args)
            bind = args.index('--bind')
            self.assertEqual(args[bind:bind + 3], ['--bind', str(socket_dir), '/run/live'])
            self.assertEqual(args.count('--bind'), 1)
            self.assertNotIn(str(self.home), args)
            idx = args.index('/models/bin', args.index('/models') + 1)
            self.assertEqual(args[idx - 2:idx], ['--ro-bind', str(self.home / 'voice/live-v1/bin' / backend)])
            self.assertEqual(args[-5:], ['/models/env/bin/python', '-I', '-B', '/agent/live_agent.py', 'serve'])
            code = Path(service.__file__).resolve().parent
            for name in ('live_agent.py', 'live_inference.py', 'live_llama.py', 'live_models.py'):
                at = args.index('/agent/' + name)
                self.assertEqual(args[at - 2:at], ['--ro-bind', str(code / name)])
            self.assertEqual(service.RENDER in args, backend == 'vulkan')
            self.assertEqual('/sys' in args, backend == 'vulkan')
            self.assertEqual(service.RADEON in args, backend == 'vulkan')
        socket_dir.rmdir()
        socket_dir.symlink_to(self.account)
        with self.assertRaisesRegex(service.LiveProblem, '^unsafe-path$'):
            service.socket_directory(self.home)
        with self.assertRaisesRegex(service.LiveProblem, '^socket-path-too-long$'):
            service.socket_directory(Path('/tmp') / ('a' * 108))

    def test_run_guards_and_suppresses_child_diagnostics_without_launching_real_service(self):
        with patch.object(service, 'supported', return_value=True), \
                patch.object(service.provision, 'installed_backends', return_value=('cpu',)), \
                patch.object(service, 'available_memory', return_value=1) as available, \
                patch.object(service.resource, 'setrlimit') as limits, \
                patch.object(service.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1)) as run:
            with self.assertRaisesRegex(service.LiveProblem, '^low-memory$'):
                service.run(self.home, 'cpu')
            run.assert_not_called()
            available.return_value = service.MIN_MEMORY_MIB
            with self.assertRaisesRegex(service.LiveProblem, '^runtime-failed$'):
                service.run(self.home, 'cpu')
            limits.assert_called_once_with(service.resource.RLIMIT_CORE, (0, 0))
            self.assertEqual(run.call_args.kwargs['stdout'], subprocess.DEVNULL)
            self.assertEqual(run.call_args.kwargs['stderr'], subprocess.DEVNULL)

    def test_install_does_not_manage_unit_and_json_never_leaks_dependency_errors(self):
        with patch.object(service.os, 'getuid', return_value=self.home.stat().st_uid), \
                patch.object(service, 'supported', return_value=True), \
                patch.object(service.provision, 'install') as install, patch.object(service, 'ctl') as ctl:
            self.assertEqual(service.dispatch(['install', str(self.home), 'vulkan']), {'ok': True})
            install.assert_called_once_with(self.home / 'voice', 'vulkan')
            ctl.assert_not_called()
        for error, problem in ((OSError('/local/secret'), 'operation-failed'), (KeyboardInterrupt(), 'interrupted')):
            output = io.StringIO()
            with patch.object(service, 'dispatch', side_effect=error), \
                    patch.object(service.os, 'umask'), redirect_stdout(output):
                self.assertEqual(service.main(['status', str(self.home)]), 1)
            self.assertEqual(json.loads(output.getvalue()), {'problem': problem})


if __name__ == '__main__':
    unittest.main()

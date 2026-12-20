import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import haru


class HaruTests(unittest.TestCase):
    def test_low_memory_never_touches_other_services_or_starts_engine(self):
        with patch.object(haru, 'check'), patch.object(haru, 'memory', return_value=(13000, 29000)), \
                patch.object(haru.subprocess, 'run') as run:
            with self.assertRaisesRegex(ValueError, 'No service changed'):
                haru.run(Path('/tmp/unused'))
            run.assert_not_called()

    def test_mismatched_model_does_not_start(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(haru, 'ROOT', Path(tmp)), \
                patch.object(haru, 'check'), patch.object(haru, 'memory', return_value=(30000, 29000)), \
                patch.object(haru.subprocess, 'run') as run:
            (Path(tmp) / 'haru.rad').write_bytes(b'wrong')
            with self.assertRaisesRegex(ValueError, 'verification failed'):
                haru.run(Path(tmp))
            run.assert_not_called()

    def test_restart_reclaims_only_dead_unix_socket(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            path = directory / 'engine.sock'
            with haru.socket.socket(haru.socket.AF_UNIX) as stale:
                stale.bind(str(path))
            with haru.listener(directory):
                self.assertTrue(path.is_socket())
                with self.assertRaises(BlockingIOError), haru.listener(directory):
                    self.fail('second listener')
            self.assertFalse(path.exists())
            path.write_text('not a socket')
            with self.assertRaises(ValueError), haru.listener(directory):
                self.fail('unsafe path')
            self.assertEqual(path.read_text(), 'not a socket')

    def test_bridge_must_be_private(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            haru.private(root)
            os.chmod(root, 0o755)
            with self.assertRaises(ValueError):
                haru.private(root)

    def test_command_never_shares_host_network_or_home(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(haru, 'ROOT', Path(tmp)), \
                patch.object(haru, 'check', return_value=Path(tmp) / 'duplex'), \
                patch.object(haru, 'memory', return_value=(30000, 29000)), \
                patch.object(haru.subprocess, 'run') as run:
            (Path(tmp) / 'haru.rad').write_bytes(b'test')
            with patch.object(haru, 'MODEL', haru.hashlib.sha256(b'test').hexdigest()):
                haru.run(Path(tmp))
            command = run.call_args.args[0]
            self.assertIn('--unshare-all', command)
            self.assertIn('--clearenv', command)
            self.assertNotIn('--share-net', command)
            self.assertNotIn(str(Path.home()), command)
            self.assertEqual(command.count('--bind'), 1)
            self.assertEqual(command[command.index('--bind')+2], '/bridge')

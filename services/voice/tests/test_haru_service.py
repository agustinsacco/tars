import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import haru_service as service


class RealtimeServiceTest(unittest.TestCase):
    def test_capacity_limits_and_quoted_paths(self):
        unit = service.unit(Path('/home/test/my %h ${HOME}'))
        self.assertIn('MemoryMax=15G\nMemorySwapMax=0', unit)
        self.assertIn('"/home/test/my %%h $${HOME}"', unit)
        self.assertIn('UMask=0077', unit)
        self.assertNotIn('Environment=', unit)
        with self.assertRaises(ValueError):
            service.unit(Path('/tmp/x\nExecStart=bad'))

    def test_enable_and_stop_only_own_unit(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(Path, 'home', return_value=Path(tmp)), \
                patch.object(service, 'ctl') as ctl, patch.object(service.haru, 'check') as check:
            home = Path(tmp) / 'test'
            path = Path(tmp) / '.config/systemd/user' / service.NAME
            ctl.side_effect = ['LoadState=not-found\nFragmentPath=\nDropInPaths=', '', str(path), '']
            service.manage(home, 'enable')
            check.assert_called_once_with(home)
            self.assertEqual(path.read_text(), service.unit(home))
            ctl.assert_called_with('enable', '--now', service.NAME)
            props = f'LoadState=loaded\nFragmentPath={path}\nDropInPaths='
            ctl.side_effect = [props, str(path), '']
            service.manage(home, 'stop')
            ctl.assert_called_with('stop', service.NAME)
            path.write_text('operator')
            ctl.side_effect = [props]
            with self.assertRaises(ValueError):
                service.manage(home, 'enable')
            self.assertEqual(path.read_text(), 'operator')
            os.chmod(path, 0o666)
            ctl.side_effect = [props]
            with self.assertRaises(ValueError):
                service.manage(home, 'restart')

    def test_never_adopt_foreign_unit_or_overrides(self):
        for props in ['FragmentPath=/tmp/alt', 'DropInPaths=/tmp/alt\nFragmentPath=']:
            with patch.object(service, 'ctl', return_value=props) as ctl, self.assertRaises(ValueError):
                service.manage(Path('/tmp/unused'), 'disable')
            self.assertEqual(ctl.call_count, 1)

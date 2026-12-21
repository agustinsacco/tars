import runpy
import unittest
from pathlib import Path
from unittest.mock import patch


bench = runpy.run_path(str(Path(__file__).with_name('accelerator.py')))


class AcceleratorTests(unittest.TestCase):
    def test_summary_pools_samples_and_uses_nearest_rank(self):
        samples = list(reversed(range(1, 41)))
        self.assertEqual(bench['summary'](samples), {'n': 40, 'median': 20.5, 'p95': 38})

    def test_first_content_excludes_role_only_delta(self):
        with patch('http.client.HTTPConnection') as http, patch('time.monotonic', side_effect=[1, 1.25, 2]):
            response = http.return_value.getresponse.return_value
            response.status = 200
            response.__iter__.return_value = [
                b'data: {"choices":[{"delta":{"role":"assistant"}}]}',
                b'data: {"choices":[{"delta":{"content":""}}]}',
                b'data: {"choices":[{"delta":{"content":"First"}}]}',
                b'data: {"choices":[{"delta":{"content":" part"}}]}',
                b'data: {"choices":[],"timings":{"predicted_n":2}}',
                b'data: [DONE]']
            self.assertEqual(bench['completion']({}), (250, 1000, 2))
            http.assert_called_once_with('127.0.0.1', 17862, timeout=45)
            http.return_value.close.assert_called_once()

    def test_truncated_answer_cannot_score_as_low_latency(self):
        with patch('http.client.HTTPConnection') as http:
            response = http.return_value.getresponse.return_value
            response.status = 200
            response.__iter__.return_value = [
                b'data: {"choices":[{"delta":{"content":"Hi"}}],"timings":{"predicted_n":2}}']
            with self.assertRaisesRegex(RuntimeError, 'Incomplete synthetic answer'):
                bench['completion']({})
            http.return_value.close.assert_called_once()

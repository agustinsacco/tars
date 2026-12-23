from dataclasses import replace
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from live_models import DEFAULT_MODEL


class ProfileTests(unittest.TestCase):
    def test_pinned_model_matches_existing_installation(self):
        profile = DEFAULT_MODEL
        self.assertEqual((profile.id, profile.family, profile.quantization),
                         ('gemma-4-e4b-it-q4_0', 'gemma-4', 'Q4_0'))
        self.assertEqual(profile.artifact.name, 'gemma-4-E4B-it-Q4_0.gguf')
        self.assertEqual(profile.artifact.size, 4590807392)
        self.assertEqual(profile.artifact.digest, 'a555b900214b477d8880e7832e0b8925e139b0159640036b09fe472b6f2097f2')
        self.assertEqual(profile.contexts, (4096, 8192, 16384, 32768))
        self.assertEqual(profile.min_memory_mib, 10240)
        self.assertEqual(profile.template, 'embedded-jinja')
        self.assertTrue(profile.native_tools and profile.json_schema and profile.thinking)

    def test_rejects_unsafe_asset_names_and_missing_pins(self):
        for changes in (dict(url='http://example.invalid/file'), dict(url='https://example.invalid/..'),
                        dict(url='https://example.invalid/../file'), dict(url='https://example.invalid/file?key=x'),
                        dict(digest=''), dict(digest='z' * 64), dict(size=0), dict(size=True)):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                replace(DEFAULT_MODEL.artifact, **changes)

    def test_rejects_unsupported_templates_and_unsafe_context_tiers(self):
        for changes in (dict(template='/tmp/file'), dict(thinking='false'), dict(min_memory_mib=0),
                        dict(context_memory_mib=()), dict(context_memory_mib=((4096, 1),)),
                        dict(context_memory_mib=((4096, 0), (8192, 1024), (16384, 512))),
                        dict(context_memory_mib=((4096, 0), (65536, 1024)))):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                replace(DEFAULT_MODEL, **changes)


if __name__ == '__main__':
    unittest.main()

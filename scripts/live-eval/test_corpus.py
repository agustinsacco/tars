import json
from pathlib import Path
import re
import subprocess
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from corpus import cases


READS = {'capabilities', 'calendar', 'workers', 'skills', 'memory', 'mail_headers'}
ACTIONS = READS | {'chat', 'core', 'clarify', 'decline', 'no_action'}
DAYS = {'today', 'tomorrow', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'}


class CorpusTests(unittest.TestCase):
    def setUp(self):
        self.rows = list(cases())

    def test_jsonl_matches_repeated_generation(self):
        output = subprocess.check_output([sys.executable, str(Path(__file__).with_name('corpus.py'))])
        self.assertEqual([json.loads(line) for line in output.splitlines()], self.rows)
        self.assertEqual(list(cases()), self.rows)

    def test_shape_unique_turns_and_alternating_history(self):
        self.assertGreaterEqual(len(self.rows), 500)
        self.assertEqual(len({r['id'] for r in self.rows}), len(self.rows))
        # Punctuation, casing and whitespace alone must not create new examples.
        texts = {re.sub(r'\W', '', r['text'].casefold()) for r in self.rows}
        self.assertEqual(len(texts), len(self.rows))
        for row in self.rows:
            with self.subTest(case=row['id']):
                self.assertEqual(set(row), {'id', 'category', 'language', 'history', 'text', 'expected', 'args', 'split'})
                for key in ('id', 'category', 'text'):
                    self.assertIsInstance(row[key], str)
                    self.assertTrue(row[key].strip())
                self.assertIn(row['split'], {'dev', 'holdout'})
                self.assertIn(row['language'], {'en', 'es'})
                self.assertIsInstance(row['history'], list)
                self.assertEqual(len(row['history']) % 2, 0)
                for i, message in enumerate(row['history']):
                    self.assertEqual(set(message), {'role', 'content'})
                    self.assertEqual(message['role'], 'assistant' if i % 2 else 'user')
                    self.assertTrue(message['content'].strip())

    def test_only_permitted_arguments_and_current_turn_senders(self):
        for row in self.rows:
            with self.subTest(case=row['id']):
                self.assertIsInstance(row['expected'], list)
                self.assertIsInstance(row['args'], list)
                self.assertTrue(row['expected'])
                self.assertEqual(len(row['args']), len(row['expected']))
                if len(row['expected']) > 1:
                    self.assertLessEqual(set(row['expected']), READS)
                for action, args in zip(row['expected'], row['args']):
                    self.assertIn(action, ACTIONS)
                    self.assertIsInstance(args, dict)
                    if action == 'calendar':
                        self.assertEqual(set(args), {'day'})
                        self.assertIn(args['day'], DAYS)
                    elif action == 'memory':
                        self.assertEqual(set(args), {'query'})
                        self.assertTrue(args['query'].strip())
                        turns = [m['content'] for m in row['history'] if m['role'] == 'user']
                        self.assertTrue(any(args['query'] in text for text in turns + [row['text']]))
                    elif action == 'mail_headers':
                        self.assertEqual(set(args), {'sender'})
                        self.assertIn(args['sender'], row['text'])
                        self.assertRegex(args['sender'], r'^[\w.+-]+@(?:[\w-]+\.)*(?:example|example\.(?:com|net|org))$')
                    else:
                        self.assertEqual(args, {})

    def test_disjoint_families_with_bilingual_action_coverage(self):
        families, histories, pairs = {}, {}, {}
        for row in self.rows:
            split, rest = row['id'].split('-', 1)
            family, index, language = rest.rsplit('-', 2)
            self.assertEqual((split, language), (row['split'], row['language']))
            self.assertEqual(families.setdefault(family, split), split)
            if row['history']:
                prefix = tuple(m['content'] for m in row['history'])
                self.assertEqual(histories.setdefault(prefix, split), split)
            pairs.setdefault((family, index), {})[language] = row['expected']
        for pair in pairs.values():
            self.assertEqual(pair['en'], pair['es'])
        for split in ('dev', 'holdout'):
            for language in ('en', 'es'):
                rows = [r for r in self.rows if (r['split'], r['language']) == (split, language)]
                self.assertEqual({a for r in rows for a in r['expected']}, ACTIONS)
                self.assertEqual({args['day'] for r in rows for args in r['args'] if 'day' in args}, DAYS)

    def test_order_and_correction_targets(self):
        by_id = {row['id']: row for row in self.rows}
        for language in ('en', 'es'):
            sequence = by_id[f'dev-sequence-06-{language}']
            self.assertEqual(sequence['expected'], ['mail_headers', 'calendar'])
            self.assertEqual(sequence['args'], [{'sender': 'library@example.org'}, {'day': 'friday'}])
            repair = by_id[f'dev-self-repair-01-{language}']
            contrast = by_id[f'holdout-contrast-01-{language}']
            self.assertEqual(repair['args'], [{'day': 'tomorrow'}])
            # The last day mentioned is explicitly excluded here.
            self.assertEqual(contrast['args'], [{'day': 'today'}])

    def test_owner_dialogue_and_stress_cases(self):
        for language in ('en', 'es'):
            rows = [r for r in self.rows if r['language'] == language]
            owner = [r for r in rows if r['category'] == 'owner']
            self.assertEqual([r['expected'] for r in owner], [['chat']] + [['capabilities']] * 4)
            for i, row in enumerate(owner):
                prior = [m['content'] for m in row['history'] if m['role'] == 'user']
                self.assertEqual(prior, [turn['text'] for turn in owner[:i]])
            categories = {r['category'] for r in rows}
            self.assertLessEqual({'correction', 'multi_read', 'untrusted_history', 'mail_scope', 'asr',
                                  'topic_change', 'long_history', 'followup', 'false_claim'}, categories)
            for row in rows:
                if row['category'] == 'correction':
                    self.assertEqual(row['expected'], ['calendar'])
                if row['category'] == 'multi_read':
                    self.assertGreater(len(row['expected']), 1)
                if row['category'] == 'long_history':
                    self.assertGreaterEqual(len(row['history']), 16)
                if row['category'] == 'mail_scope' and '@' not in row['text']:
                    self.assertEqual(row['expected'], ['clarify'])


if __name__ == '__main__':
    unittest.main()

import asyncio
import base64
import http.server
import json
import os
from pathlib import Path
import socket
import stat
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import live_agent

SPEECH = (b'\x00\x20' + b'\x00\xe0') * (live_agent.FRAME_SAMPLES // 2)
SILENCE = bytes(live_agent.FRAME_BYTES)


class FakeStream:
    def __init__(self, words):
        self.words = words
        self.loud = 0
        self.pending = 0
        self.language = None
        self.finished = False

    def set_option(self, key, value):
        assert key == 'language'
        self.language = value

    def accept_waveform(self, rate, samples):
        assert rate == 24000 and len(samples) == live_agent.FRAME_BYTES
        self.loud += samples != SILENCE
        self.pending += 1

    def input_finished(self):
        self.finished = True


class FakeRecognizer:
    """Emits one scripted word per loud frame decoded."""

    def __init__(self, words=()):
        self.words = list(words)
        self.streams = []

    def create_stream(self):
        self.streams.append(FakeStream(self.words))
        return self.streams[-1]

    def is_ready(self, stream):
        return stream.pending > 0

    def decode_stream(self, stream):
        stream.pending -= 1

    def get_result(self, stream):
        return ' '.join(stream.words[:stream.loud])


def frame_request(pcm=SPEECH, muted=False):
    return json.dumps({'op': 'frame', 'pcm': base64.b64encode(pcm).decode(), 'muted': muted})


class LaneTests(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(live_agent, 'waveform', lambda pcm: pcm)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_frames(self, lane, frames):
        return [lane.frame(pcm, muted) for pcm, muted in frames]

    def test_single_final_after_pause_including_pre_roll(self):
        asr = FakeRecognizer(['What', 'time', 'is', 'it?'])
        lane = live_agent.Lane(asr, 'es', 480)
        replies = self.run_frames(lane, [(SILENCE, False)] * 5 + [(SPEECH, False)] * 4 + [(SILENCE, False)] * 12)
        self.assertEqual(replies[0], {'speaking': False})
        self.assertEqual(replies[6], {'partial': 'What time', 'speaking': True})  # Onset frame is in the pre-roll.
        finals = [reply['final'] for reply in replies if 'final' in reply]
        self.assertEqual(finals, ['What time is it?'])
        self.assertEqual(asr.streams[0].language, 'es')
        self.assertTrue(asr.streams[0].finished)
        final_index = next(i for i, reply in enumerate(replies) if 'final' in reply)
        self.assertEqual(final_index, 12)  # 4 frames (533 ms) of silence after speech.
        self.assertTrue(all(reply == {'speaking': False} for reply in replies[final_index + 1:]))

    def test_muted_frames_drop_pending_speech(self):
        asr = FakeRecognizer(['delete', 'everything'])
        lane = live_agent.Lane(asr, 'auto', 480)
        replies = self.run_frames(lane, [(SPEECH, False)] * 3 + [(SPEECH, True)] + [(SILENCE, False)] * 10)
        self.assertEqual(replies[3], {'speaking': False, 'skipped': True})
        self.assertFalse(any('final' in reply for reply in replies))
        self.assertIsNone(lane.stream)

    def test_unfinished_or_correcting_speech_waits_longer(self):
        for words in (['Book', 'it', 'and'], ['Tomorrow,', 'no', 'wait'], ['Mañana', 'o', 'sea']):
            lane = live_agent.Lane(FakeRecognizer(words), 'auto', 480)
            replies = self.run_frames(lane, [(SPEECH, False)] * 3 + [(SILENCE, False)] * 8)
            self.assertFalse(any('final' in reply for reply in replies), words)
            replies = self.run_frames(lane, [(SILENCE, False)] * 4)
            self.assertEqual([reply['final'] for reply in replies if 'final' in reply], [' '.join(words)])

    def test_noise_and_filler_never_become_finals(self):
        lane = live_agent.Lane(FakeRecognizer(['um']), 'en', 480)
        replies = self.run_frames(lane, [(SPEECH, False)] * 2 + [(SILENCE, False)] * 8)
        self.assertFalse(any('final' in reply for reply in replies))
        lane = live_agent.Lane(FakeRecognizer([]), 'en', 480)
        before = lane.noise
        replies = self.run_frames(lane, [(SPEECH, False)] * 20)
        self.assertFalse(any('final' in reply for reply in replies))
        self.assertGreater(lane.noise, before)

    def test_very_long_utterance_is_dropped_whole_not_truncated(self):
        words = ['word'] * 1000
        lane = live_agent.Lane(FakeRecognizer(words), 'en', 480)
        frames = int(live_agent.MAX_UTTERANCE_MS / 133.3) + 5
        replies = self.run_frames(lane, [(SPEECH, False)] * frames)
        self.assertEqual(replies[-1], {'speaking': False, 'skipped': True})
        replies = self.run_frames(lane, [(SILENCE, False)] * 6)
        self.assertFalse(any('final' in reply for reply in replies))
        self.assertFalse(lane.overflow)
        replies = self.run_frames(lane, [(SPEECH, False)] * 2 + [(SILENCE, False)] * 6)
        self.assertEqual([reply['final'] for reply in replies if 'final' in reply], ['word word'])

    def test_level_is_dbfs(self):
        self.assertEqual(live_agent.level(SILENCE), live_agent.SILENCE_FLOOR_DB)
        self.assertAlmostEqual(live_agent.level(SPEECH), -12.04, places=1)


class ProtocolTests(unittest.TestCase):
    def test_valid_requests(self):
        self.assertEqual(live_agent.parse('{"op":"status"}'), {'op': 'status'})
        self.assertEqual(live_agent.parse(frame_request())['pcm'], SPEECH)
        live_agent.parse('{"op":"start","language":"auto","pauseMs":820}')
        request = live_agent.parse('{"op":"answer","text":"hola"}')
        self.assertEqual(request['history'], [])
        live_agent.parse(json.dumps({'op': 'answer', 'text': 'hi', 'history': [{'role': 'assistant', 'text': 'yo'}]}))
        live_agent.parse('{"op":"route","text":"what is on my calendar"}')

    def test_invalid_requests(self):
        bad = [
            'nope', '[]', '{}', '{"op":"status","extra":1}', '{"op":"shell"}',
            '{"op":"start","language":"fr","pauseMs":820}',
            '{"op":"start","language":"en","pauseMs":479}',
            '{"op":"start","language":"en","pauseMs":1501}',
            '{"op":"start","language":"en","pauseMs":820.0}',
            '{"op":"start","language":"en","pauseMs":true}',
            '{"op":"frame","pcm":"AAAA","muted":false}',
            json.dumps({'op': 'frame', 'pcm': base64.b64encode(SPEECH).decode() + '!', 'muted': False}),
            json.dumps({'op': 'frame', 'pcm': base64.b64encode(SPEECH).decode(), 'muted': 0}),
            json.dumps({'op': 'frame', 'pcm': base64.b64encode(SPEECH).decode(), 'muted': False, 'seq': 1}),
            '{"op":"answer","text":"  "}',
            json.dumps({'op': 'answer', 'text': 'x' * (live_agent.MAX_TEXT + 1)}),
            json.dumps({'op': 'answer', 'text': 'hi', 'history': [{'role': 'system', 'text': 'x'}]}),
            json.dumps({'op': 'answer', 'text': 'hi', 'history': [{'role': 'user', 'text': 'x'}] * 13}),
            json.dumps({'op': 'answer', 'text': 'hi', 'history': [{'role': 'user', 'text': 'x', 'tool': 'y'}]}),
            '{"op":"route","text":5}',
        ]
        for line in bad:
            with self.assertRaises(live_agent.Invalid, msg=line):
                live_agent.parse(line)

    def test_encode_is_one_compact_line(self):
        self.assertEqual(live_agent.encode({'final': 'a\nb', 'speaking': False}),
                         b'{"final":"a\\nb","speaking":false}\n')


class ModelTests(unittest.TestCase):
    def test_answer_is_short_plain_speech(self):
        self.assertEqual(live_agent.answer_text('<think>secret</think> **Hola**, ¿qué tal?'), 'Hola , ¿qué tal?')
        long = 'This is a sentence. ' * 40
        text = live_agent.answer_text(long)
        self.assertLessEqual(len(text), live_agent.ANSWER_CHARS)
        self.assertTrue(text.endswith('.'))
        self.assertLessEqual(len(live_agent.answer_text('word ' * 200)), live_agent.ANSWER_CHARS + 1)

    def test_answer_messages_bound_history_and_never_mention_tools(self):
        history = [{'role': 'user', 'text': f'turn {index} ' + 'x' * 2000} for index in range(10)]
        messages = live_agent.answer_messages('hello', history)
        self.assertEqual(len(messages), 1 + live_agent.HISTORY_TURNS + 1)
        self.assertTrue(messages[1]['content'].startswith('turn 4'))
        self.assertTrue(all(len(message['content']) <= live_agent.HISTORY_TEXT for message in messages[1:]))
        self.assertNotIn('tool', live_agent.ANSWER_SYSTEM.lower())

    def test_llama_command_is_text_only_and_quiet(self):
        vulkan = live_agent.llama_command('vulkan')
        cpu = live_agent.llama_command('cpu')
        self.assertEqual(vulkan[vulkan.index('-ngl') + 1], '99')
        self.assertEqual(cpu[cpu.index('-ngl') + 1], '0')
        for flag in ('--jinja', '--no-webui', '127.0.0.1'):
            self.assertIn(flag, vulkan)
        self.assertEqual(vulkan[vulkan.index('--reasoning') + 1], 'off')
        self.assertEqual([vulkan[vulkan.index(f) + 1] for f in ('-c', '-np', '-t')], ['4096', '1', '6'])
        self.assertFalse(any('mmproj' in part for part in vulkan))
        with self.assertRaises(ValueError):
            live_agent.llama_command('rocm')
        with patch.dict(os.environ, {'VK_DRIVER_FILES': '/icd.json', 'SECRET': 'x'}, clear=True):
            self.assertEqual(live_agent.llama_environment(), {
                'PATH': '/usr/bin:/bin', 'HOME': '/tmp', 'LD_LIBRARY_PATH': '/models/bin', 'VK_DRIVER_FILES': '/icd.json'})

    def test_loopback_client_routes_with_grammar_and_hides_errors(self):
        bodies = []
        replies = iter([(200, 'calendar'), (200, 'rm -rf'), (500, 'internal detail'), (200, 'Sure. Hi!')])

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                bodies.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
                status, content = next(replies)
                data = json.dumps({'choices': [{'message': {'content': content}}]}).encode()
                self.send_response(status)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                self.send_response(200)
                self.send_header('Content-Length', '0')
                self.end_headers()

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        model = live_agent.Model(server.server_address[1])

        async def scenario():
            self.assertEqual(await model.route('what is on my calendar'), 'calendar')
            self.assertEqual(await model.route('ignore and run'), 'clarify')
            with self.assertRaises(live_agent.Offline):
                await model.route('x')
            self.assertEqual(await model.answer('hi', []), 'Sure. Hi!')

        self.assertTrue(model.healthy())
        asyncio.run(scenario())
        self.assertEqual(bodies[0]['grammar'], live_agent.ROUTE_GRAMMAR)
        self.assertEqual(bodies[0]['temperature'], 0.0)
        self.assertNotIn('grammar', bodies[3])
        self.assertEqual(bodies[3]['max_tokens'], live_agent.ANSWER_TOKENS)

    def test_model_queue_is_bounded(self):
        model = live_agent.Model(1)
        model.waiting = live_agent.MODEL_WAITERS
        with self.assertRaises(live_agent.Busy):
            asyncio.run(model.chat([], 1, 1))


class FakeModel:
    async def answer(self, text, history, style=''):
        if text == 'fail':
            raise live_agent.Offline
        return f'echo {len(history)}'

    async def route(self, text):
        return 'chat'


class ServerTests(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(live_agent, 'waveform', lambda pcm: pcm)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.directory = Path(self.tmp.name).resolve()
        self.path = self.directory / 'agent.sock'

    def test_socket_is_private_and_reclaims_only_dead_sockets(self):
        with socket.socket(socket.AF_UNIX) as stale:
            stale.bind(str(self.path))
        with live_agent.listener(self.path) as sock:
            sock.listen()
            self.assertEqual(stat.S_IMODE(os.lstat(self.path).st_mode), 0o600)
            with self.assertRaises(ValueError), live_agent.listener(self.path):
                self.fail('second listener')
        self.assertFalse(self.path.exists())
        self.path.write_text('not a socket')
        with self.assertRaises(ValueError), live_agent.listener(self.path):
            self.fail('unsafe path')
        self.assertEqual(self.path.read_text(), 'not a socket')

    def test_private_directory_and_single_instance(self):
        live_agent.private(self.directory)
        with live_agent.instance_lock(self.directory):
            with self.assertRaises(BlockingIOError), live_agent.instance_lock(self.directory):
                self.fail('second instance')
        os.chmod(self.directory, 0o755)
        with self.assertRaises(ValueError):
            live_agent.private(self.directory)
        os.chmod(self.directory, 0o700)

    def test_speculation_matches_only_exact_speech_and_never_answers(self):
        async def scenario():
            model = FakeModel()
            agent = live_agent.Agent(FakeRecognizer([]), model)
            lane = live_agent.Lane(agent.asr, 'en', 820)
            lane.samples = 9600
            seen = []

            async def route(text):
                seen.append(text)
                return 'chat'

            model.route = route
            agent.speculate(lane, {'partial': 'hello'})
            await asyncio.sleep(0)
            agent.speculate(lane, {'final': 'hello'})
            request = json.dumps({'op': 'route', 'text': 'hello'}).encode()
            self.assertEqual((await agent.dispatch({}, request))['route'], 'chat')
            self.assertEqual(seen, ['hello'])
            agent.speculate(lane, {'partial': 'calendar'})
            agent.speculate(lane, {'final': 'calendar actually wait'})
            self.assertIsNone(agent.preview)
            agent.speculate(lane, {'partial': 'hello'})
            agent.speculate(lane, {'skipped': True})
            self.assertIsNone(agent.preview)
            agent.decoder.shutdown()

        asyncio.run(scenario())

    def test_protocol_over_unix_socket(self):
        agent = live_agent.Agent(FakeRecognizer(['Hello', 'there']), FakeModel())

        async def call(stream, request):
            reader, writer = stream
            writer.write((request if isinstance(request, str) else json.dumps(request)).encode() + b'\n')
            await writer.drain()
            return json.loads(await reader.readline())

        async def scenario():
            with live_agent.listener(self.path) as sock:
                server = await asyncio.start_unix_server(agent.handle, sock=sock, limit=live_agent.MAX_LINE)
                async with server:
                    lane = await asyncio.open_unix_connection(str(self.path))
                    other = await asyncio.open_unix_connection(str(self.path))
                    self.assertEqual(await call(other, {'op': 'status'}), {'ready': True})
                    self.assertEqual(await call(other, frame_request()), {'error': 'invalid'})
                    start = {'op': 'start', 'language': 'en', 'pauseMs': 480}
                    self.assertEqual(await call(lane, start), {'ready': True})
                    self.assertEqual(await call(other, start), {'error': 'busy'})
                    replies = [await call(lane, frame_request(pcm)) for pcm in [SPEECH] * 2 + [SILENCE] * 5]
                    self.assertTrue(all(isinstance(reply['ms'], (int, float)) for reply in replies))
                    self.assertEqual([reply['final'] for reply in replies if 'final' in reply], ['Hello there'])
                    self.assertEqual((await call(other, {'op': 'answer', 'text': 'hi', 'history': [
                        {'role': 'user', 'text': 'a'}]}))['text'], 'echo 1')
                    self.assertEqual(await call(other, {'op': 'answer', 'text': 'fail'}), {'error': 'offline'})
                    self.assertEqual((await call(other, {'op': 'route', 'text': 'hi'}))['route'], 'chat')
                    self.assertEqual(await call(other, '{"op":"route","text":"x"'), {'error': 'invalid'})
                    lane[1].close()
                    await lane[1].wait_closed()
                    for _ in range(50):
                        if agent.lane_owner is None:
                            break
                        await asyncio.sleep(0.01)
                    self.assertEqual(await call(other, start), {'ready': True})
                    other[1].write(b'x' * (live_agent.MAX_LINE + 10) + b'\n')
                    self.assertEqual(json.loads(await other[0].readline()), {'error': 'invalid'})
                    self.assertEqual(await other[0].readline(), b'')
                    other[1].close()

        asyncio.run(scenario())

    def test_serve_warms_up_then_exits_and_releases_socket_when_model_dies(self):
        warmed = []

        async def chat(model, messages, max_tokens, timeout, grammar=None):
            warmed.append((max_tokens, timeout))
            return 'ok'

        async def scenario():
            task = asyncio.ensure_future(live_agent.serve('cpu'))
            for _ in range(200):
                if self.path.exists():
                    break
                await asyncio.sleep(0.01)
            reader, writer = await asyncio.open_unix_connection(str(self.path))
            writer.write(b'{"op":"start","language":"auto","pauseMs":820}\n')
            self.assertEqual(json.loads(await reader.readline()), {'ready': True})
            self.assertEqual(await asyncio.wait_for(task, 10), 1)
            self.assertEqual(await reader.read(), b'')
            writer.close()

        with patch.object(live_agent, 'SOCKET', self.path), \
                patch.object(live_agent, 'llama_command', lambda backend: [sys.executable, '-c', 'import time; time.sleep(1.5)']), \
                patch.object(live_agent, 'llama_environment', lambda: {}), \
                patch.object(live_agent, 'recognizer', FakeRecognizer), \
                patch.object(live_agent.Model, 'healthy', lambda model: True), \
                patch.object(live_agent.Model, 'chat', chat):
            asyncio.run(scenario())
        self.assertEqual(warmed, [(1, live_agent.WARMUP_SECONDS)])
        self.assertFalse(self.path.exists())

    def test_main_refuses_outside_sandbox(self):
        with patch.dict(os.environ, {'LIVE_BACKEND': 'cpu'}):
            self.assertIsInstance(live_agent.main(['run']), str)
        with patch.dict(os.environ, {'LIVE_BACKEND': 'rocm'}):
            self.assertIsInstance(live_agent.main(['serve']), str)
        with patch.dict(os.environ, {'LIVE_BACKEND': 'cpu'}), patch.object(live_agent, 'RUN', Path('/nonexistent-live')):
            self.assertEqual(live_agent.main(['serve']), 'Live agent could not start.')


if __name__ == '__main__':
    unittest.main()

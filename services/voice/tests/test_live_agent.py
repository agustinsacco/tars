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

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parent)]
import live_agent
import live_llama
from live_models import DEFAULT_MODEL
from live_fixture import FixtureRuntime

SPEECH = (b'\x00\x20' + b'\x00\xe0') * (live_agent.FRAME_SAMPLES // 2)
SILENCE = bytes(live_agent.FRAME_BYTES)


class FakeStream:
    def __init__(self, words):
        self.words = words
        self.loud = 0
        self.pending = 0
        self.leading_silence = 0
        self.language = None
        self.finished = False

    def set_option(self, key, value):
        assert key == 'language'
        self.language = value

    def accept_waveform(self, rate, samples):
        assert rate == 24000 and len(samples) == live_agent.FRAME_BYTES
        if not self.loud and samples == SILENCE:
            self.leading_silence += 1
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

    def test_immediate_speech_after_reset_has_left_context_without_extra_wait(self):
        asr = FakeRecognizer(['no', 'thanks'])
        lane = live_agent.Lane(asr, 'auto', 590)
        for lead in (0, 1, 2, 6):
            lane.frame(SPEECH, True)
            self.run_frames(lane, [(SILENCE, False)] * lead)
            replies = self.run_frames(lane, [(SPEECH, False)] * 2)
            self.assertEqual(replies[-1]['partial'], 'no thanks')
            self.assertEqual(asr.streams[-1].leading_silence, 2)
            self.assertEqual(lane.samples, (min(2, lead) + 2) * live_agent.FRAME_SAMPLES)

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

    def silence_to_final(self, words, adaptive, pause=480, speech=None, lane=None):
        """Silent frames after the scripted speech until the final, or None within 30 frames."""
        lane = lane or live_agent.Lane(FakeRecognizer(words), 'en', pause, adaptive)
        self.run_frames(lane, speech or [(SPEECH, False)] * len(words))
        for index in range(30):
            reply = lane.frame(SILENCE, False)
            if 'final' in reply:
                return index + 1, reply['final']
        return None, None

    def test_adaptive_keeps_complete_questions_as_fast_as_fixed(self):
        for words in (['What', 'time', 'is', 'it?'], ['what', 'time', 'is', 'it'], ['qué', 'hora', 'es'],
                      ['Thank', 'you'], ['Turn', 'it', 'off.']):
            fixed = self.silence_to_final(words, False)
            self.assertEqual(self.silence_to_final(words, True), fixed, words)
            self.assertEqual(fixed[0], 4, words)

    def test_adaptive_waits_longer_for_fragments_trailing_words_and_corrections(self):
        cases = (
            (['Check', 'tomorrow'], 4, 10),  # Fragment without an ending: +750 ms.
            (['Friday', 'no', 'wait', 'Saturday', 'morning'], 4, 9),  # Recent correction: +650 ms.
            (['Book', 'it', 'and'], 11, 15),  # Trailing conjunction: fixed +900, adaptive +500 more.
            (['Mañana', 'o', 'sea'], 11, 15),
        )
        for words, fixed, adaptive in cases:
            self.assertEqual(self.silence_to_final(words, False), (fixed, ' '.join(words)), words)
            self.assertEqual(self.silence_to_final(words, True), (adaptive, ' '.join(words)), words)

    def test_adaptive_extra_is_bounded(self):
        lane = live_agent.Lane(FakeRecognizer([]), 'en', 1500, True)
        lane.hesitation_ms = 10_000
        pause, stall = lane._endpoint('Book it and')
        self.assertEqual(pause, live_agent.ADAPTIVE_MAX_MS)
        self.assertLess(pause, live_agent.FORCE_PAUSE_MS)
        self.assertLessEqual(stall, 2 * 1500 + live_agent.CORRECTION_EXTRA_MS + live_agent.HESITATION_MAX_MS)
        self.assertEqual(lane._endpoint('Is it raining?'), (1500, 3000))
        self.assertEqual(live_agent.Lane(FakeRecognizer([]), 'en', 1500)._endpoint('Book it'), (1500, 3000))

    def test_adaptive_learns_the_speakers_own_pauses(self):
        words = ['Remind', 'me', 'about', 'lunch']
        gap = [(SPEECH, False)] * 2 + [(SILENCE, False)] * 9 + [(SPEECH, False)] * 2  # A 1.2 s hesitation.
        # Fixed mode ends the turn inside the hesitation and cuts the request in half.
        lane = live_agent.Lane(FakeRecognizer(words), 'en', 820)
        self.assertEqual([r['final'] for r in self.run_frames(lane, gap) if 'final' in r], ['Remind me'])
        self.assertEqual(self.silence_to_final(words, True, 820), (9, 'Remind me about lunch'))
        lane = live_agent.Lane(FakeRecognizer(words), 'en', 820, True)
        self.assertEqual(self.silence_to_final(words, True, 820, gap, lane), (12, 'Remind me about lunch'))
        self.assertAlmostEqual(lane.hesitation_ms, 1200, delta=1)
        lane.recognizer = FakeRecognizer(words)
        self.assertEqual(self.silence_to_final(words, True, 820, None, lane), (12, 'Remind me about lunch'))
        self.assertAlmostEqual(lane.hesitation_ms, 600, delta=1)  # Decays after a fluent turn.

    def test_level_is_dbfs(self):
        self.assertEqual(live_agent.level(SILENCE), live_agent.SILENCE_FLOOR_DB)
        self.assertAlmostEqual(live_agent.level(SPEECH), -12.04, places=1)


class ProtocolTests(unittest.TestCase):
    def test_valid_requests(self):
        self.assertEqual(live_agent.parse('{"op":"status"}'), {'op': 'status'})
        self.assertEqual(live_agent.parse(frame_request())['pcm'], SPEECH)
        self.assertFalse(live_agent.parse('{"op":"start","language":"auto","pauseMs":820}')['adaptive'])
        self.assertTrue(live_agent.parse('{"op":"start","language":"en","pauseMs":820,"adaptive":true}')['adaptive'])
        self.assertEqual(live_agent.parse(json.dumps(INFER))['format'], 'text')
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
            '{"op":"start","language":"en","pauseMs":820,"adaptive":1}',
            '{"op":"start","language":"en","pauseMs":820,"adaptive":null}',
            json.dumps({'op': 'answer', 'text': 'hi', 'style': 'x' * 1000, 'history': [{'role': 'user', 'text': 'x' * 1900}] * 9}),
            json.dumps({**INFER, 'messages': [{'role': 'user', 'content': 'x' * live_agent.MAX_INFER_LINE}]}),
            json.dumps({**INFER, 'extra': True}),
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
        vulkan = live_llama.LlamaCpp(DEFAULT_MODEL, 'vulkan', 32768).command()
        cpu = live_llama.LlamaCpp(DEFAULT_MODEL, 'cpu', 4096).command()
        self.assertEqual(vulkan[vulkan.index('-ngl') + 1], '99')
        self.assertEqual(cpu[cpu.index('-ngl') + 1], '0')
        for flag in ('--jinja', '--no-webui', '127.0.0.1'):
            self.assertIn(flag, vulkan)
        # Thinking is enabled per request through chat_template_kwargs and returned apart from content.
        self.assertEqual(vulkan[vulkan.index('--reasoning') + 1], 'auto')
        self.assertEqual(vulkan[vulkan.index('--reasoning-format') + 1], 'deepseek')
        self.assertEqual([vulkan[vulkan.index(f) + 1] for f in ('-c', '-np', '-t')], ['32768', '1', '6'])
        self.assertEqual(cpu[cpu.index('-c') + 1], '4096')
        self.assertEqual(vulkan[vulkan.index('--cache-ram') + 1], str(live_llama.PROMPT_CACHE_MIB))
        self.assertFalse(any('mmproj' in part for part in vulkan))
        for backend, context in (('rocm', 4096), ('cpu', 65536), ('cpu', 5000)):
            with self.assertRaises(ValueError):
                live_llama.LlamaCpp(DEFAULT_MODEL, backend, context)
        with patch.dict(os.environ, {'VK_DRIVER_FILES': '/icd.json', 'SECRET': 'x'}, clear=True):
            self.assertEqual(live_llama.LlamaCpp(DEFAULT_MODEL, 'cpu', 4096).environment(), {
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
        runtime = live_llama.LlamaCpp(DEFAULT_MODEL, 'cpu', 4096, port=server.server_address[1])
        model = live_agent.Model(runtime)

        async def scenario():
            self.assertEqual(await model.route('what is on my calendar'), 'calendar')
            self.assertEqual(await model.route('ignore and run'), 'clarify')
            with self.assertRaises(live_agent.Offline):
                await model.route('x')
            self.assertEqual(await model.answer('hi', []), 'Sure. Hi!')

        self.assertTrue(runtime.healthy())
        asyncio.run(scenario())
        self.assertEqual(bodies[0]['grammar'], 'root ::= ' + ' | '.join(map(json.dumps, live_agent.ROUTES)))
        self.assertEqual(bodies[0]['temperature'], 0.0)
        self.assertNotIn('grammar', bodies[3])
        self.assertEqual(bodies[3]['max_tokens'], live_agent.ANSWER_TOKENS)

    def test_context_ceiling_guards_memory(self):
        self.assertEqual(DEFAULT_MODEL.context_ceiling(12000), 32768)
        self.assertEqual(DEFAULT_MODEL.context_ceiling(8192), 32768)
        self.assertEqual(DEFAULT_MODEL.context_ceiling(7500), 16384)
        self.assertEqual(DEFAULT_MODEL.context_ceiling(6500), 8192)
        self.assertEqual(DEFAULT_MODEL.context_ceiling(0), 4096)
        self.assertIsInstance(live_agent.available_memory(), int)
        with patch('builtins.open', side_effect=OSError):
            self.assertEqual(live_agent.available_memory(), 0)

    def test_model_queue_is_bounded(self):
        model = live_agent.Model(FixtureRuntime())
        model.waiting = live_agent.MODEL_WAITERS
        with self.assertRaises(live_agent.Busy):
            asyncio.run(model.chat([], 1, 1))


class FakeModel:
    def __init__(self):
        self.routed = []
        self.inferred = []

    async def answer(self, text, history, style=''):
        if text == 'fail':
            raise live_agent.Offline
        return f'echo {len(history)}'

    async def route(self, text):
        self.routed.append(text)
        return 'chat'

    async def infer(self, request):
        self.inferred.append(request)
        return {'text': 'ok', 'calls': [], 'inputTokens': 3, 'outputTokens': 1}


INFER = {'op': 'infer', 'messages': [{'role': 'system', 'content': 'Be brief.'}, {'role': 'user', 'content': 'hi'}],
         'temperature': 0.6, 'topP': 0.95, 'topK': 64, 'thinking': False, 'maxTokens': 120, 'context': 4096,
         'format': 'text'}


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

    def test_frames_never_start_model_work(self):
        async def scenario():
            model = FakeModel()
            agent = live_agent.Agent(FakeRecognizer(['What', 'time', 'is', 'it?']), model)
            owner = {'lane': None}
            start = json.dumps({'op': 'start', 'language': 'en', 'pauseMs': 480}).encode()
            self.assertEqual((await agent.dispatch(owner, start)), {'ready': True})
            for pcm in [SPEECH] * 4 + [SILENCE] * 8:
                await agent.dispatch(owner, frame_request(pcm).encode())
            await asyncio.sleep(0.01)
            self.assertEqual((model.routed, model.inferred), ([], []))
            self.assertFalse(hasattr(agent, 'preview'))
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
                server = await asyncio.start_unix_server(agent.handle, sock=sock, limit=live_agent.MAX_INFER_LINE)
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
                    reply = await call(other, INFER)
                    self.assertEqual({key: reply[key] for key in ('text', 'calls', 'inputTokens', 'outputTokens')},
                                     {'text': 'ok', 'calls': [], 'inputTokens': 3, 'outputTokens': 1})
                    self.assertIsInstance(reply['ms'], (int, float))
                    self.assertEqual(await call(other, {**INFER, 'format': 'json'}), {'error': 'invalid'})
                    padded = {**INFER, 'messages': [{'role': 'user', 'content': 'x' * 100_000}]}
                    self.assertEqual((await call(other, padded))['text'], 'ok')
                    self.assertEqual(await call(other, '{"op":"route","text":"x"'), {'error': 'invalid'})
                    lane[1].close()
                    await lane[1].wait_closed()
                    for _ in range(50):
                        if agent.lane_owner is None:
                            break
                        await asyncio.sleep(0.01)
                    self.assertEqual(await call(other, start), {'ready': True})
                    other[1].write(b'x' * (live_agent.MAX_INFER_LINE + 10) + b'\n')
                    self.assertEqual(json.loads(await other[0].readline()), {'error': 'invalid'})
                    self.assertEqual(await other[0].readline(), b'')
                    other[1].close()

        asyncio.run(scenario())

    def test_serve_warms_alternate_adapter_then_releases_socket_when_child_dies(self):
        runtime = FixtureRuntime()

        async def scenario():
            task = asyncio.ensure_future(live_agent.serve(runtime))
            for _ in range(200):
                if self.path.exists():
                    break
                await asyncio.sleep(0.01)
            reader, writer = await asyncio.open_unix_connection(str(self.path))

            async def send(request):
                writer.write(live_agent.encode(request))
                await writer.drain()
                return json.loads(await reader.readline())

            self.assertEqual(await send({'op': 'status'}), {'ready': True})
            self.assertEqual(await send({'op': 'start', 'language': 'auto', 'pauseMs': 820}), {'ready': True})
            self.assertEqual((await send({'op': 'route', 'text': 'hi'}))['route'], 'chat')
            self.assertEqual((await send({'op': 'answer', 'text': 'hi'}))['text'], 'Hello!')
            reply = await send({**INFER, 'context': 32768})
            self.assertEqual(reply.pop('text'), 'Echo: hi')
            self.assertIsInstance(reply.pop('ms'), (float, int))
            self.assertEqual(reply, {'calls': [], 'inputTokens': 11, 'outputTokens': 2})
            for options in ({'thinking': True}, {'format': 'json', 'schema': {'type': 'object'}},
                            {'format': 'native', 'tools': [{'type': 'function', 'function': {'name': 'read'}}]},
                            {'model': 'other'}, {'backend': 'vulkan'}):
                self.assertEqual(await send({**INFER, **options}), {'error': 'invalid'})
            self.assertEqual(await asyncio.wait_for(task, 10), 1)
            self.assertEqual(await reader.read(), b'')
            writer.close()
            await writer.wait_closed()

        with patch.object(live_agent, 'SOCKET', self.path), patch.object(live_agent, 'recognizer', FakeRecognizer):
            asyncio.run(scenario())
        self.assertEqual(runtime.chats, [(1, live_agent.WARMUP_SECONDS, None),
                                         (4, live_agent.ROUTE_SECONDS, live_agent.ROUTES),
                                         (live_agent.ANSWER_TOKENS, live_agent.ANSWER_SECONDS, None)])
        self.assertEqual(runtime.budgets, [8192 - INFER['maxTokens']])
        self.assertFalse(self.path.exists())

    def test_main_selects_only_pinned_profile_and_memory_ceiling(self):
        with patch.dict(os.environ, {'LIVE_BACKEND': 'cpu', 'LIVE_MODEL': 'other'}), \
                patch.object(live_agent, 'RUN', self.directory), patch.object(live_agent, 'available_memory', return_value=7500), \
                patch.object(live_agent, 'serve', return_value=0) as serve, patch.object(os, 'umask'):
            self.assertEqual(live_agent.main(['serve']), 0)
        runtime = serve.call_args.args[0]
        self.assertIs(runtime.profile, DEFAULT_MODEL)
        self.assertEqual((runtime.backend, runtime.context), ('cpu', 16384))

    def test_main_refuses_outside_sandbox(self):
        with patch.dict(os.environ, {'LIVE_BACKEND': 'cpu'}):
            self.assertIsInstance(live_agent.main(['run']), str)
        with patch.dict(os.environ, {'LIVE_BACKEND': 'rocm'}):
            self.assertIsInstance(live_agent.main(['serve']), str)
        with patch.dict(os.environ, {'LIVE_BACKEND': 'cpu'}), patch.object(live_agent, 'RUN', Path('/nonexistent-live')):
            self.assertEqual(live_agent.main(['serve']), 'Live agent could not start.')


if __name__ == '__main__':
    unittest.main()

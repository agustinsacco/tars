import asyncio
import copy
import http.server
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parent)]
import live_agent
import live_inference
from live_inference import Invalid, Offline
from live_llama import LlamaCpp, decode
from live_models import DEFAULT_MODEL
from live_fixture import FIXTURE_MODEL

CALENDAR = {'type': 'function', 'function': {
    'name': 'calendar', 'description': 'Read the owner calendar for one day.',
    'parameters': {'type': 'object', 'properties': {'day': {'type': 'string', 'enum': ['today', 'tomorrow']}},
                   'required': ['day'], 'additionalProperties': False}}}
CAPABILITIES = {'type': 'function', 'function': {'name': 'capabilities'}}
DECISION = {'type': 'object', 'properties': {
    'action': {'type': 'string', 'enum': ['chat', 'calendar', 'clarify']},
    'day': {'anyOf': [{'type': 'string', 'maxLength': 10}, {'type': 'null'}]},
    'confidence': {'type': 'number', 'minimum': 0, 'maximum': 1}}, 'required': ['action']}
BASE = {'op': 'infer', 'messages': [{'role': 'system', 'content': 'You are TARS.\nBe brief.'},
                                    {'role': 'user', 'content': 'What is on today?'}],
        'temperature': 0.2, 'topP': 0.95, 'topK': 64, 'thinking': False, 'maxTokens': 120, 'context': 4096,
        'format': 'native', 'tools': [CALENDAR, CAPABILITIES]}


def request(**changes):
    value = copy.deepcopy(BASE)
    value.update(changes)
    for key in [key for key, item in value.items() if item is None]:
        del value[key]
    return value


def parsed(**changes):
    return live_inference.parse_infer(request(**changes))


def completion(content=None, calls=None, finish='stop', usage=None, reasoning=None):
    message = {'role': 'assistant', 'content': content}
    if calls is not None:
        message['tool_calls'] = calls
    if reasoning is not None:
        message['reasoning_content'] = reasoning
    data = {'choices': [{'message': message, 'finish_reason': finish}]}
    data['usage'] = usage if usage is not None else {'prompt_tokens': 40, 'completion_tokens': 7}
    return data


def call(name, arguments):
    return {'id': 'x', 'type': 'function', 'function': {'name': name, 'arguments': arguments}}


class ParseTests(unittest.TestCase):
    def test_valid_requests_are_normalized(self):
        value = parsed()
        self.assertEqual([tool['function']['name'] for tool in value['tools']], ['calendar', 'capabilities'])
        self.assertEqual(value['tools'][1]['function']['parameters'], {'type': 'object', 'properties': {}})
        self.assertNotIn('op', value)
        text = parsed(format='text', tools=None, thinking=True, context=32768, temperature=1, topP=1, topK=1)
        self.assertEqual(text['tools'], [])
        self.assertEqual(parsed(format='json', tools=None, schema=DECISION)['schema'], DECISION)
        self.assertEqual(parsed(format='native', tools=None)['tools'], [])
        history = [{'role': 'user', 'content': 'a'}, {'role': 'assistant', 'content': 'b'}, {'role': 'user', 'content': 'c'}]
        self.assertEqual(parsed(messages=history)['messages'], history)

    def test_invalid_requests(self):
        bad = [
            dict(extra=1), dict(messages=[]), dict(messages='hi'),
            dict(messages=[{'role': 'tool', 'content': 'x'}]),
            dict(messages=[{'role': 'user', 'content': 'x', 'name': 'y'}]),
            dict(messages=[{'role': 'user', 'content': 'a'}, {'role': 'system', 'content': 'late'}, {'role': 'user', 'content': 'b'}]),
            dict(messages=[{'role': 'user', 'content': 'a'}, {'role': 'assistant', 'content': 'b'}]),
            dict(messages=[{'role': 'user', 'content': '   '}]),
            dict(messages=[{'role': 'user', 'content': 'a\x00b'}]),
            dict(messages=[{'role': 'user', 'content': '\ud800'}]),
            dict(messages=[{'role': 'user', 'content': 'x'}] * 65),
            dict(temperature=1.3), dict(temperature=-0.1), dict(temperature=True), dict(temperature=float('nan')),
            dict(topP=0.05), dict(topP='1'), dict(topK=0), dict(topK=101), dict(topK=64.0),
            dict(thinking=1), dict(maxTokens=0), dict(maxTokens=513), dict(maxTokens=True),
            dict(context=4000), dict(context=65536), dict(context=4096.0), dict(context=True),
            dict(format='xml'), dict(format='text'), dict(format='json'),
            dict(format='json', tools=None), dict(format='json', tools=None, schema={'type': 'string'}),
            dict(format='text', tools=None, schema=DECISION), dict(schema=DECISION),
            dict(tools=[]), dict(tools=[CALENDAR] * 2), dict(tools=[CAPABILITIES] * 17),
            dict(tools=[{'type': 'function', 'function': {'name': 'rm -rf'}}]),
            dict(tools=[{'type': 'function', 'function': {'name': 'x', 'parameters': {'type': 'string'}}}]),
            dict(tools=[{'type': 'function', 'function': {'name': 'x', 'code': 'y'}}]),
            dict(tools=[{'type': 'builtin', 'function': {'name': 'x'}}]),
            dict(tools=[{'type': 'function', 'function': {'name': 'x', 'strict': 'yes'}}]),
            dict(tools=[{'type': 'function', 'function': {'name': 'x', 'description': 'd' * 1025}}]),
        ]
        for changes in bad:
            with self.assertRaises(Invalid, msg=changes):
                parsed(**changes)
        missing = request()
        del missing['topK']
        with self.assertRaises(Invalid):
            live_inference.parse_infer(missing)

    def test_schema_subset_is_closed(self):
        valid = [{'type': 'object', 'properties': {}}, {'type': 'object', 'additionalProperties': True},
                 {'type': 'array', 'items': {'type': 'integer', 'minimum': 0}, 'maxItems': 3},
                 {'enum': ['a', 1, None]}, {'const': 'x'}, {'anyOf': [{'type': 'null'}, {'type': 'boolean'}]}]
        for item in valid:
            self.assertIs(live_inference.schema(item), item)
        deep = {'type': 'string'}
        for _ in range(live_inference.MAX_SCHEMA_DEPTH + 1):
            deep = {'type': 'array', 'items': deep}
        invalid = [
            {}, [], {'type': 'date'}, {'type': 'string', 'pattern': '.*'}, {'type': 'string', 'format': 'email'},
            {'$ref': '#/x'}, {'type': 'object', 'required': ['missing'], 'properties': {}},
            {'type': 'object', 'properties': {'a': {'type': 'string'}}, 'required': ['a', 'a']},
            {'type': 'string', 'properties': {}}, {'type': 'string', 'items': {'type': 'string'}},
            {'type': 'object', 'additionalProperties': {'type': 'string'}}, {'enum': []}, {'enum': [{'a': 1}]},
            {'type': 'string', 'maxLength': -1}, {'type': 'number', 'minimum': float('inf')}, deep,
            {'type': 'object', 'properties': {f'p{i}': {'type': 'string', 'description': 'd' * 900} for i in range(20)}},
        ]
        for item in invalid:
            with self.assertRaises(Invalid, msg=item):
                live_inference.schema(item)


def llama_result(data, request, prompt_tokens):
    return live_inference.result(decode(data), request, prompt_tokens)


class ResultTests(unittest.TestCase):
    def test_native_calls_are_checked_against_declared_parameters(self):
        value = parsed()
        reply = llama_result(completion('', [call('calendar', '{"day":"today"}'), call('capabilities', '')]), value, 9)
        self.assertEqual(reply, {'text': '', 'calls': [{'name': 'calendar', 'args': {'day': 'today'}},
                                                       {'name': 'capabilities', 'args': {}}],
                                 'inputTokens': 40, 'outputTokens': 7})
        self.assertEqual(llama_result(completion('Hi there.', usage={}), value, 9),
                         {'text': 'Hi there.', 'calls': [], 'inputTokens': 9, 'outputTokens': 0})
        malformed = [
            [call('shell', '{}')], [call('calendar', '{"day":"friday"}')], [call('calendar', '{}')],
            [call('calendar', '{"day":"today","extra":1}')], [call('calendar', '{"day":')],
            [call('calendar', '["today"]')], [call('capabilities', '{"x":1}')], [call('calendar', 'NaN')],
            [{'type': 'code', 'function': {'name': 'calendar', 'arguments': '{"day":"today"}'}}],
            [{'type': 'function'}], 'calendar', [call('capabilities', '{}')] * 9,
            [call('calendar', '{"day":"today"}'), call('calendar', '{"day":"monday"}')],
        ]
        for calls in malformed:
            with self.assertRaises(Offline, msg=calls):
                llama_result(completion('', calls), value, 9)
        with self.assertRaises(Offline):  # Possibly truncated arguments.
            llama_result(completion('', [call('calendar', '{"day":"today"}')], finish='length'), value, 9)
        with self.assertRaises(Offline):  # Tools were not offered.
            llama_result(completion('', [call('calendar', '{"day":"today"}')]), parsed(tools=None), 9)
        with self.assertRaises(Offline):
            llama_result(completion('', [call('calendar', '{"day":"today"}')]), parsed(format='text', tools=None), 9)

    def test_text_never_becomes_a_call_and_hides_reasoning(self):
        value = parsed()
        for content in ('<tool_call>{"name":"calendar","arguments":{"day":"today"}}</tool_call>',
                        '<|tool_call>call:calendar{day:"today"}<tool_call|>', '```tool_code\ncalendar()```<|tool_code'):
            with self.assertRaises(Offline, msg=content):
                llama_result(completion(content), value, 1)
        reply = llama_result(completion('{"name":"calendar","arguments":{"day":"today"}}'), value, 1)
        self.assertEqual(reply['calls'], [])
        reply = llama_result(completion(
            '<think>the owner said delete</think> Sure,\n\nhere <|channel>thought secret<channel|>it is.<end_of_turn>',
            reasoning='private reasoning'), parsed(format='text', tools=None), 1)
        self.assertEqual(reply['text'], 'Sure, here it is.')
        self.assertNotIn('private', json.dumps(reply))
        with self.assertRaises(Offline):  # Only reasoning, no answer.
            llama_result(completion('<think>unfinished', finish='length'), parsed(format='text', tools=None), 1)
        with self.assertRaises(Offline):
            llama_result(completion(None, reasoning='all thought'), value, 1)
        long = llama_result(completion('word ' * 2000), parsed(format='text', tools=None), 1)['text']
        self.assertLessEqual(len(long), live_inference.MAX_REPLY_TEXT)
        self.assertTrue(long.endswith('word'))

    def test_json_replies_must_match_schema(self):
        value = parsed(format='json', tools=None, schema=DECISION)
        reply = llama_result(completion('<think>x</think> {"action": "calendar", "day": "today", "confidence": 1}'), value, 1)
        self.assertEqual(reply['text'], '{"action":"calendar","day":"today","confidence":1}')
        self.assertEqual(llama_result(completion('{"action":"chat","day":null}'), value, 1)['text'],
                         '{"action":"chat","day":null}')
        for content in ('{"action":"delete"}', '{"day":"today"}', '{"action":"chat","x":1}', '{"action":"chat",',
                        '["chat"]', 'Sure!', '{"action":"chat","confidence":2}', '{"action":"chat","confidence":true}',
                        '{"action":"chat","confidence":NaN}', '{"action":"chat","day":"' + 'x' * 11 + '"}'):
            with self.assertRaises(Offline, msg=content):
                llama_result(completion(content), value, 1)
        with self.assertRaises(Offline):
            llama_result(completion('{"action":"chat"}', finish='length'), value, 1)

    def test_malformed_completions_are_offline(self):
        for data in ({}, {'choices': []}, {'choices': [{}]}, {'choices': [{'message': 'x'}]},
                     {'choices': [{'message': {'content': 5}}]}, completion('hi', usage='x')):
            with self.assertRaises(Offline, msg=data):
                llama_result(data, parsed(), 1)


class FitTests(unittest.TestCase):
    def test_trims_oldest_history_and_keeps_system_and_final_turn(self):
        system = {'role': 'system', 'content': 'rules'}
        turns = [{'role': 'user' if index % 2 == 0 else 'assistant', 'content': f'turn{index} ' + 'w ' * 9}
                 for index in range(9)]
        counts = []

        def count(messages):
            counts.append(len(messages))
            return sum(len(message['content'].split()) for message in messages)

        messages, tokens = live_inference.fit(count, [system] + turns, 45)
        self.assertLessEqual(tokens, 45)
        self.assertEqual(messages[0], system)
        self.assertEqual(messages[-1], turns[-1])
        self.assertEqual(messages[1]['role'], 'user')
        self.assertEqual(messages[1:], turns[-len(messages) + 1:])
        self.assertLessEqual(len(counts), 4)
        self.assertEqual(live_inference.fit(count, turns, 1000), (turns, 90))
        with self.assertRaises(Invalid):
            live_inference.fit(count, [system, turns[0]], 5)

    def test_budget_reserves_output_and_respects_runtime_ceiling(self):
        seen = []
        prompt = {'tokens': 3000}
        alone = [{'role': 'user', 'content': 'x'}]

        def infer(post, request, ceiling, timeout):
            runtime = LlamaCpp(DEFAULT_MODEL, 'cpu', ceiling)
            runtime.post = post
            return live_inference.infer(runtime, request, time.monotonic() + timeout)

        def post(path, body, timeout):
            seen.append(path)
            if path == '/apply-template':
                return {'prompt': 'p' * 5000}
            if path == '/tokenize':
                return {'tokens': [0] * prompt['tokens']}
            return completion('ok')

        infer(post, parsed(context=32768, maxTokens=200, messages=alone), 4096, 5)
        self.assertEqual(seen, ['/apply-template', '/tokenize', '/v1/chat/completions'])
        seen.clear()
        with self.assertRaises(Invalid):  # Thinking reserves 1024 + 512 tokens: 4096 leaves 2560 < 3000.
            infer(post, parsed(context=4096, thinking=True, maxTokens=512, messages=alone), 32768, 5)
        prompt['tokens'] = 4000
        with self.assertRaises(Invalid):  # The memory-guarded ceiling wins over the requested context.
            infer(post, parsed(context=32768, maxTokens=200, messages=alone), 4096, 5)
        self.assertEqual(infer(post, parsed(context=32768, maxTokens=200, messages=alone), 32768, 5)['text'], 'ok')
        self.assertEqual(seen.count('/v1/chat/completions'), 1)
        seen.clear()
        short = {'prompt': 'p' * 100}
        infer(lambda path, body, timeout: (seen.append(path), short if path == '/apply-template'
                                          else completion('ok'))[1], parsed(), 4096, 5)
        self.assertEqual(seen, ['/apply-template', '/v1/chat/completions'])  # Bytes bound tokens.
        with self.assertRaises(Offline):
            infer(post, parsed(), 4096, 0)
        self.assertEqual(len(seen), 2)  # No network request after the deadline.


class FakeLlama:
    """Loopback stand-in for llama-server's template, tokenizer and chat endpoints."""

    def __init__(self, test):
        self.bodies = []
        self.replies = []
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                owner.bodies.append((self.path, body))
                if self.path == '/apply-template':
                    data = {'prompt': '<bos>' + '\n'.join(m['role'] + ': ' + m['content'] for m in body['messages'])}
                elif self.path == '/tokenize':
                    data = {'tokens': list(range(len(body['content'].split())))}
                else:
                    data = owner.replies.pop(0)
                status = 500 if data == 'error' else 200
                raw = json.dumps({'error': {'message': 'private detail'}} if status == 500 else data).encode()
                self.send_response(status)
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        test.addCleanup(self.server.server_close)
        test.addCleanup(self.server.shutdown)
        self.port = self.server.server_address[1]

    def chat_bodies(self):
        return [body for path, body in self.bodies if path == '/v1/chat/completions']


class ModelHttpTests(unittest.TestCase):
    def test_alternate_profile_drives_llama_command_template_and_capabilities(self):
        llama = FakeLlama(self)
        llama.replies = [completion('Hi.'), completion('Hello.')]
        with self.assertRaises(ValueError):
            LlamaCpp(FIXTURE_MODEL, 'cpu', 16384)
        runtime = LlamaCpp(FIXTURE_MODEL, 'cpu', 8192, port=llama.port)
        command = runtime.command()
        self.assertEqual(command[command.index('-m') + 1], '/models/fixture.gguf')
        self.assertIn('--no-jinja', command)
        self.assertNotIn('--reasoning', command)
        model = live_agent.Model(runtime)

        async def scenario():
            self.assertEqual(await model.answer('Hi', []), 'Hi.')
            self.assertEqual((await model.infer(parsed(format='text', tools=None)))['text'], 'Hello.')
            with self.assertRaises(Invalid):
                await model.infer(parsed())  # Tools are unsupported, not silently dropped.

        asyncio.run(scenario())
        self.assertEqual(len(llama.chat_bodies()), 2)
        for _, body in llama.bodies:
            self.assertFalse(set(body) & {'chat_template_kwargs', 'thinking_budget_tokens', 'tools'})

    def test_infer_sends_strict_llama_requests(self):
        llama = FakeLlama(self)
        llama.replies = [
            completion('', [call('calendar', '{"day":"tomorrow"}')], reasoning='hidden'),
            completion('{"action":"clarify"}'),
            completion('Hola.'),
            'error',
        ]
        model = live_agent.Model(LlamaCpp(DEFAULT_MODEL, 'cpu', 8192, port=llama.port))

        async def scenario():
            native = await model.infer(parsed(thinking=True, temperature=0, topK=40))
            self.assertEqual(native['calls'], [{'name': 'calendar', 'args': {'day': 'tomorrow'}}])
            self.assertNotIn('hidden', json.dumps(native))
            structured = await model.infer(parsed(format='json', tools=None, schema=DECISION))
            self.assertEqual(structured['text'], '{"action":"clarify"}')
            self.assertEqual((await model.infer(parsed(format='text', tools=None)))['text'], 'Hola.')
            with self.assertRaises(Offline):
                await model.infer(parsed(format='text', tools=None))

        asyncio.run(scenario())
        native, structured, text, _ = llama.chat_bodies()
        self.assertEqual(native['tools'], parsed()['tools'])
        self.assertEqual((native['tool_choice'], native['parallel_tool_calls']), ('auto', True))
        self.assertEqual(native['chat_template_kwargs'], {'enable_thinking': True})
        self.assertEqual(native['max_tokens'], 120 + live_inference.THINKING_TOKENS)
        self.assertEqual(native['thinking_budget_tokens'], live_inference.THINKING_TOKENS)
        self.assertEqual((native['temperature'], native['top_p'], native['top_k'], native['stream']), (0, 0.95, 40, False))
        self.assertNotIn('response_format', native)
        self.assertEqual(structured['response_format'], {
            'type': 'json_schema', 'json_schema': {'name': 'reply', 'strict': True, 'schema': DECISION}})
        self.assertNotIn('tools', structured)
        self.assertEqual(structured['chat_template_kwargs'], {'enable_thinking': False})
        self.assertNotIn('thinking_budget_tokens', structured)
        self.assertEqual(structured['max_tokens'], 120)
        self.assertEqual(set(text) & {'tools', 'response_format', 'grammar'}, set())
        self.assertEqual(llama.bodies[0][0], '/apply-template')
        self.assertEqual(llama.bodies[0][1]['messages'], BASE['messages'])

    def test_long_history_is_trimmed_to_the_requested_context(self):
        llama = FakeLlama(self)
        llama.replies = [completion('ok')]
        history = []
        for index in range(20):
            history.append({'role': 'user', 'content': f'question {index} ' + 'word ' * 150})
            history.append({'role': 'assistant', 'content': f'answer {index} ' + 'word ' * 150})
        messages = [BASE['messages'][0]] + history + [{'role': 'user', 'content': 'and now?'}]
        model = live_agent.Model(LlamaCpp(DEFAULT_MODEL, 'cpu', 32768, port=llama.port))
        asyncio.run(model.infer(parsed(messages=messages, format='text', tools=None, context=4096)))
        sent = llama.chat_bodies()[0]['messages']
        self.assertEqual(sent[0], BASE['messages'][0])
        self.assertEqual(sent[-1], {'role': 'user', 'content': 'and now?'})
        self.assertEqual(sent[1]['role'], 'user')
        self.assertLess(len(sent), len(messages))
        rendered = '\n'.join(m['role'] + ': ' + m['content'] for m in sent)
        self.assertLessEqual(len(rendered.split()), 4096 - 120)
        self.assertTrue(any(path == '/tokenize' for path, _ in llama.bodies))

    def test_old_ops_keep_thinking_off(self):
        llama = FakeLlama(self)
        llama.replies = [completion('calendar'), completion('Hi.')]
        model = live_agent.Model(LlamaCpp(DEFAULT_MODEL, 'cpu', 4096, port=llama.port))

        async def scenario():
            self.assertEqual(await model.route('what is on today'), 'calendar')
            self.assertEqual(await model.answer('hi', []), 'Hi.')

        asyncio.run(scenario())
        self.assertTrue(all(body['chat_template_kwargs'] == {'enable_thinking': False} for body in llama.chat_bodies()))


class SocketTests(unittest.TestCase):
    def test_infer_over_private_socket_with_real_model_client(self):
        llama = FakeLlama(self)
        llama.replies = [completion('Today you have lunch.', [call('calendar', '{"day":"today"}')]),
                         completion('', [call('calendar', '{"day":"someday"}')])]
        agent = live_agent.Agent(object(), live_agent.Model(LlamaCpp(DEFAULT_MODEL, 'cpu', 4096, port=llama.port)))

        async def scenario(path):
            with live_agent.listener(path) as sock:
                server = await asyncio.start_unix_server(agent.handle, sock=sock, limit=live_agent.MAX_INFER_LINE)
                async with server:
                    reader, writer = await asyncio.open_unix_connection(str(path))

                    async def send(body):
                        writer.write(json.dumps(body).encode() + b'\n')
                        await writer.drain()
                        return json.loads(await reader.readline())

                    reply = await send(request())
                    self.assertEqual(set(reply), {'text', 'calls', 'ms', 'inputTokens', 'outputTokens'})
                    self.assertEqual(reply['calls'], [{'name': 'calendar', 'args': {'day': 'today'}}])
                    self.assertEqual(reply['text'], 'Today you have lunch.')
                    self.assertEqual(await send(request()), {'error': 'offline'})
                    self.assertEqual(await send(request(topK=0)), {'error': 'invalid'})
                    self.assertEqual(await send(request(format='json')), {'error': 'invalid'})
                    writer.close()
                    await writer.wait_closed()

        with tempfile.TemporaryDirectory() as directory:
            asyncio.run(scenario(Path(directory).resolve() / 'agent.sock'))
        agent.decoder.shutdown()
        self.assertEqual(len(llama.chat_bodies()), 2)


if __name__ == '__main__':
    unittest.main()

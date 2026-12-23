"""Pinned llama.cpp adapter. Only the selected binary is visible at /models/bin."""

import http.client
import json
import os
from pathlib import Path
import time

from live_inference import Completion, MAX_CALLS, Offline, THINKING_TOKENS, ToolCall, output_tokens
from live_models import Asset, ModelProfile

MODELS = Path('/models')
SERVER = 'llama-server'
PORT = 17861
PROMPT_CACHE_MIB = 1024
RELEASE_ROOT = 'llama-b13526'
LLAMA = 'https://github.com/ggml-org/llama.cpp/releases/download/b13526/'
BINARIES = {
    'cpu': Asset(LLAMA + 'llama-b13526-bin-ubuntu-x64.tar.gz',
                 '517848f4ca9a4cee721bbfda48c410cc899716a2832d7dfb4edb7f57fdddde96', 24795142),
    'vulkan': Asset(LLAMA + 'llama-b13526-bin-ubuntu-vulkan-x64.tar.gz',
                    '74df2d5a31d1a462fb4da7dc9cdfcccdd42b8ad3fe2ac6deddd9c77b6f32f3e8', 29456712),
}


def decode(data):
    """Only structured OpenAI calls become candidates for shared tool validation."""
    try:
        choice = data['choices'][0]
        message = choice['message']
        usage = data.get('usage') or {}
        raw = message.get('tool_calls')
        if raw is None:
            raw = []
        if not isinstance(raw, list) or len(raw) > MAX_CALLS:
            raise Offline
        calls = []
        for call in raw:
            if call.get('type', 'function') != 'function':
                raise Offline
            function = call['function']
            calls.append(ToolCall(function['name'], function['arguments']))
        return Completion(message.get('content'), tuple(calls), choice.get('finish_reason') == 'length',
                          usage.get('prompt_tokens'), usage.get('completion_tokens'))
    except (KeyError, IndexError, TypeError, AttributeError):
        raise Offline from None


def remaining(deadline):
    timeout = deadline - time.monotonic()
    if timeout <= 0:
        raise Offline
    return timeout


class LlamaCpp:
    def __init__(self, profile: ModelProfile, backend: str, context: int, *, port=PORT):
        if backend not in BINARIES or type(context) is not int or context not in profile.contexts:
            raise ValueError('unsupported runtime configuration')
        self.profile = profile
        self.backend = backend
        self.context = context
        self.port = port

    def command(self):
        command = [str(MODELS / 'bin' / SERVER), '-m', str(MODELS / self.profile.artifact.name),
                   '--host', '127.0.0.1', '--port', str(self.port), '-ngl', '99' if self.backend == 'vulkan' else '0',
                   '--jinja' if self.profile.template == 'embedded-jinja' else '--no-jinja']
        if self.profile.thinking:
            command.extend(['--reasoning', 'auto', '--reasoning-format', 'deepseek'])
        return command + ['-c', str(self.context), '-np', '1', '-t', '6',
                          '--cache-ram', str(PROMPT_CACHE_MIB), '--no-webui']

    def environment(self):
        environment = {'PATH': '/usr/bin:/bin', 'HOME': '/tmp', 'LD_LIBRARY_PATH': str(MODELS / 'bin')}
        for name in ('VK_DRIVER_FILES', 'VK_ICD_FILENAMES'):
            if name in os.environ:
                environment[name] = os.environ[name]
        return environment

    def _request(self, method, path, body, timeout):
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=timeout)
        try:
            payload = None if body is None else json.dumps(body).encode()
            headers = {} if body is None else {'Content-Type': 'application/json'}
            connection.request(method, path, body=payload, headers=headers)
            response = connection.getresponse()
            data = response.read(2 * 1024 * 1024)
            return response.status, data
        finally:
            connection.close()

    def post(self, path, body, timeout):
        """POST JSON to llama-server and return the decoded object. Errors carry no details."""
        try:
            status, data = self._request('POST', path, body, timeout)
            value = json.loads(data) if status == 200 else None
        except (OSError, http.client.HTTPException, ValueError):
            raise Offline from None
        if not isinstance(value, dict):
            raise Offline
        return value

    def healthy(self):
        try:
            return self._request('GET', '/health', None, 2.0)[0] == 200
        except (OSError, http.client.HTTPException):
            return False

    def _chat_body(self, messages, max_tokens, thinking=False):
        body = {'messages': messages, 'max_tokens': max_tokens, 'stream': False, 'cache_prompt': True}
        if self.profile.thinking:
            body['chat_template_kwargs'] = {'enable_thinking': thinking}
        return body

    def complete(self, messages, max_tokens, timeout, labels=None):
        body = self._chat_body(messages, max_tokens)
        body.update(temperature=0.0 if labels else 0.6, top_p=0.95)
        if labels:
            body['grammar'] = 'root ::= ' + ' | '.join(json.dumps(label) for label in labels)
        try:
            content = self.post('/v1/chat/completions', body, timeout)['choices'][0]['message']['content']
        except (KeyError, IndexError, TypeError):
            raise Offline from None
        if not isinstance(content, str):
            raise Offline
        return content

    def _infer_body(self, request, messages):
        body = self._chat_body(messages, output_tokens(request), request['thinking'])
        body.update(temperature=request['temperature'], top_p=request['topP'], top_k=request['topK'])
        if request['thinking']:
            body['thinking_budget_tokens'] = THINKING_TOKENS
        if request['tools']:
            body.update(tools=request['tools'], tool_choice='auto', parallel_tool_calls=True)
        if request['format'] == 'json':
            body['response_format'] = {'type': 'json_schema', 'json_schema': {
                'name': 'reply', 'strict': True, 'schema': request['schema']}}
        return body

    def prompt_tokens(self, request, messages, budget, deadline):
        body = self._infer_body(request, messages)
        rendered = self.post('/apply-template', body, remaining(deadline)).get('prompt')
        if not isinstance(rendered, str):
            raise Offline
        size = len(rendered.encode('utf-8'))
        if size <= budget:
            return size  # Every token covers at least one byte, so this is an upper bound.
        tokenize = {'content': rendered, 'add_special': False, 'parse_special': True}
        tokens = self.post('/tokenize', tokenize, remaining(deadline)).get('tokens')
        if not isinstance(tokens, list):
            raise Offline
        return len(tokens)

    def generate(self, request, messages, deadline):
        body = self._infer_body(request, messages)
        return decode(self.post('/v1/chat/completions', body, remaining(deadline)))

"""Bounded local inference for the Live agent's private `infer` op.

The parent process supplies the system prompt, tool definitions and any JSON schema; nothing here
comes from the speaker directly. Requests are strictly validated, prompts are trimmed to the
requested context budget, hidden reasoning is dropped and model output only becomes tool calls
through native structured calls, each checked against its declared parameters.
Nothing here logs prompts, messages, reasoning or results, and no tool is ever executed.
"""

from dataclasses import dataclass
import json
import math
import re
from typing import Protocol

from live_models import CONTEXTS, ModelProfile

ROLES = ('system', 'user', 'assistant')
FORMATS = ('native', 'json', 'text')
REQUIRED = ('op', 'messages', 'temperature', 'topP', 'topK', 'thinking', 'maxTokens', 'context', 'format')
OPTIONAL = ('tools', 'schema')

MAX_PAYLOAD = 128 * 1024
MAX_MESSAGES = 64
MAX_TOOLS = 16
MAX_CALLS = 2
MAX_OUTPUT_TOKENS = 512
# Reasoning tokens are generated before the answer and share the output limit.
THINKING_TOKENS = 1024
MAX_DESCRIPTION = 1024
MAX_SCHEMA_BYTES = 16 * 1024
MAX_SCHEMA_DEPTH = 6
MAX_ENUM = 64
MAX_REPLY_TEXT = 4000
MAX_REPLY_BYTES = 30 * 1024
TOOL_NAME = re.compile(r'[A-Za-z_][A-Za-z0-9_]{0,63}')
CONTROL = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')

# JSON Schema subset accepted for tool parameters and json replies. Objects reject properties
# that are not declared unless additionalProperties is explicitly true.
SCHEMA_TYPES = ('object', 'array', 'string', 'integer', 'number', 'boolean', 'null')
SCHEMA_KEYWORDS = frozenset((
    'type', 'description', 'title', 'enum', 'const', 'anyOf', 'properties', 'required',
    'additionalProperties', 'items', 'minItems', 'maxItems', 'minLength', 'maxLength', 'minimum', 'maximum'))

# Hidden reasoning or raw template markup that must never reach speech or the parent as text.
REASONING = re.compile(
    r'<(think|thinking|thought|reasoning)>.*?(</\1>|$)|<\|channel>.*?(<channel\|>|$)', re.S | re.I)
SPECIAL = re.compile(r'<\|[A-Za-z_]*\|?>|<[A-Za-z_]+\|>|</?(?:start_of_turn|end_of_turn|bos|eos)>')
TOOL_MARKUP = re.compile(r'<\|?/?tool_call\|?>|tool_call\|>|<\|?tool_code', re.I)


class Invalid(Exception):
    """A request that does not match the protocol."""


class Offline(Exception):
    """The model or recognizer did not produce an acceptable result."""


@dataclass(frozen=True)
class ToolCall:
    name: str
    arguments: str | dict


@dataclass(frozen=True)
class Completion:
    content: str | None
    calls: tuple[ToolCall, ...] = ()
    truncated: bool = False
    input_tokens: int | None = None
    output_tokens: int | None = None


class InferenceRuntime(Protocol):
    """Blocking local adapter. Deadlines use monotonic time across all stages of one infer."""

    profile: ModelProfile
    context: int

    def command(self) -> list[str]: ...
    def environment(self) -> dict[str, str]: ...
    def healthy(self) -> bool: ...
    def complete(self, messages: list, max_tokens: int, timeout: float, labels: tuple | None) -> str: ...
    def prompt_tokens(self, request: dict, messages: list, budget: int, deadline: float) -> int: ...
    def generate(self, request: dict, messages: list, deadline: float) -> Completion: ...


# ---------------------------------------------------------------------------- request

def _string(value, limit):
    if not isinstance(value, str) or len(value) > limit or CONTROL.search(value):
        raise Invalid
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:  # Lone surrogates from JSON escapes.
        raise Invalid from None
    return value


def _number(value, low, high):
    if type(value) not in (int, float) or not math.isfinite(value) or not low <= value <= high:
        raise Invalid
    return value


def _integer(value, low, high):
    if type(value) is not int or not low <= value <= high:
        raise Invalid
    return value


def _scalar(value):
    if value is not None and type(value) not in (str, int, float, bool):
        raise Invalid
    if isinstance(value, str):
        _string(value, MAX_DESCRIPTION)
    elif type(value) is float and not math.isfinite(value):
        raise Invalid
    return value


def schema(value, depth=0):
    """Validate a parent-supplied schema against the supported subset. Returns it unchanged."""
    if depth == 0 and len(json.dumps(value, separators=(',', ':'))) > MAX_SCHEMA_BYTES:
        raise Invalid
    if depth > MAX_SCHEMA_DEPTH or not isinstance(value, dict) or not set(value) <= SCHEMA_KEYWORDS:
        raise Invalid
    if not {'type', 'anyOf', 'enum', 'const'} & set(value):
        raise Invalid
    if 'type' in value and value['type'] not in SCHEMA_TYPES:
        raise Invalid
    for key in ('description', 'title'):
        if key in value:
            _string(value[key], MAX_DESCRIPTION)
    if 'enum' in value:
        if not isinstance(value['enum'], list) or not 1 <= len(value['enum']) <= MAX_ENUM:
            raise Invalid
        for item in value['enum']:
            _scalar(item)
    if 'const' in value:
        _scalar(value['const'])
    if 'anyOf' in value:
        if not isinstance(value['anyOf'], list) or not 1 <= len(value['anyOf']) <= 8:
            raise Invalid
        for item in value['anyOf']:
            schema(item, depth + 1)
    if 'properties' in value:
        properties = value['properties']
        if value.get('type') != 'object' or not isinstance(properties, dict) or len(properties) > 32:
            raise Invalid
        for name, item in properties.items():
            _string(name, 64)
            schema(item, depth + 1)
    if 'required' in value:
        required = value['required']
        if (not isinstance(required, list) or len(set(map(str, required))) != len(required)
                or not all(isinstance(name, str) and name in value.get('properties', {}) for name in required)):
            raise Invalid
    if 'additionalProperties' in value and type(value['additionalProperties']) is not bool:
        raise Invalid
    if 'items' in value:
        if value.get('type') != 'array':
            raise Invalid
        schema(value['items'], depth + 1)
    for key in ('minItems', 'maxItems', 'minLength', 'maxLength'):
        if key in value:
            _integer(value[key], 0, 10000)
    for key in ('minimum', 'maximum'):
        if key in value:
            _number(value[key], -1e15, 1e15)
    return value


def _messages(value):
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_MESSAGES:
        raise Invalid
    for index, item in enumerate(value):
        if not isinstance(item, dict) or set(item) != {'role', 'content'} or item['role'] not in ROLES:
            raise Invalid
        if item['role'] == 'system' and index != 0:
            raise Invalid
        if not _string(item['content'], MAX_PAYLOAD).strip():
            raise Invalid
    if value[-1]['role'] != 'user':
        raise Invalid
    return [{'role': item['role'], 'content': item['content']} for item in value]


def _tools(value):
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_TOOLS:
        raise Invalid
    tools, names = [], set()
    for item in value:
        if not isinstance(item, dict) or set(item) != {'type', 'function'} or item['type'] != 'function':
            raise Invalid
        function = item['function']
        if (not isinstance(function, dict) or 'name' not in function
                or not set(function) <= {'name', 'description', 'parameters', 'strict'}):
            raise Invalid
        name = function['name']
        if not isinstance(name, str) or not TOOL_NAME.fullmatch(name) or name in names:
            raise Invalid
        names.add(name)
        definition = {'name': name}
        if 'description' in function:
            definition['description'] = _string(function['description'], MAX_DESCRIPTION)
        parameters = function.get('parameters', {'type': 'object', 'properties': {}})
        if not isinstance(parameters, dict) or parameters.get('type') != 'object':
            raise Invalid
        definition['parameters'] = schema(parameters)
        if 'strict' in function:
            if type(function['strict']) is not bool:
                raise Invalid
            definition['strict'] = function['strict']
        tools.append({'type': 'function', 'function': definition})
    return tools


def parse_infer(request):
    """Validate a decoded `infer` request. Returns a normalized copy."""
    keys = set(request)
    if not set(REQUIRED) <= keys or not keys <= set(REQUIRED) | set(OPTIONAL):
        raise Invalid
    if type(request['thinking']) is not bool or request['format'] not in FORMATS:
        raise Invalid
    if type(request['context']) is not int or request['context'] not in CONTEXTS:
        raise Invalid
    output = request['format']
    if ('tools' in request and output != 'native') or (('schema' in request) != (output == 'json')):
        raise Invalid
    parsed = {
        'messages': _messages(request['messages']),
        'temperature': _number(request['temperature'], 0, 1.2),
        'topP': _number(request['topP'], 0.1, 1),
        'topK': _integer(request['topK'], 1, 100),
        'thinking': request['thinking'],
        'maxTokens': _integer(request['maxTokens'], 1, MAX_OUTPUT_TOKENS),
        'context': request['context'],
        'format': output,
        'tools': _tools(request['tools']) if 'tools' in request else [],
    }
    if output == 'json':
        if not isinstance(request['schema'], dict) or request['schema'].get('type') != 'object':
            raise Invalid
        parsed['schema'] = schema(request['schema'])
    return parsed


# ---------------------------------------------------------------------------- output checks

def _same(left, right):
    return left == right and isinstance(left, bool) == isinstance(right, bool)


def _is_type(value, kind):
    if kind == 'object':
        return isinstance(value, dict)
    if kind == 'array':
        return isinstance(value, list)
    if kind == 'string':
        return isinstance(value, str)
    if kind == 'integer':
        return type(value) is int
    if kind == 'number':
        return type(value) in (int, float) and math.isfinite(value)
    if kind == 'boolean':
        return isinstance(value, bool)
    return value is None


def conforms(value, rule):
    """True when a decoded value matches a schema accepted by `schema`."""
    if 'anyOf' in rule and not any(conforms(value, item) for item in rule['anyOf']):
        return False
    if 'const' in rule and not _same(value, rule['const']):
        return False
    if 'enum' in rule and not any(_same(value, item) for item in rule['enum']):
        return False
    kind = rule.get('type')
    if kind is None:
        return True
    if not _is_type(value, kind):
        return False
    if kind == 'object':
        properties = rule.get('properties', {})
        if any(name not in value for name in rule.get('required', ())):
            return False
        for name, item in value.items():
            if name in properties:
                if not conforms(item, properties[name]):
                    return False
            elif rule.get('additionalProperties') is not True:
                return False
    elif kind == 'array':
        if not rule.get('minItems', 0) <= len(value) <= rule.get('maxItems', MAX_ENUM):
            return False
        if 'items' in rule and not all(conforms(item, rule['items']) for item in value):
            return False
    elif kind == 'string':
        if not rule.get('minLength', 0) <= len(value) <= rule.get('maxLength', MAX_REPLY_TEXT):
            return False
    elif kind in ('integer', 'number'):
        if value < rule.get('minimum', -math.inf) or value > rule.get('maximum', math.inf):
            return False
    return True


def _reject_constant(name):
    raise ValueError(name)


def _json(text):
    try:
        return json.loads(text, parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        raise Offline from None


def visible(content):
    """Model text without hidden reasoning or template markup. Unparsed tool calls are refused."""
    if content is None:
        return ''
    if not isinstance(content, str):
        raise Offline
    text = REASONING.sub(' ', content)
    if TOOL_MARKUP.search(text):
        raise Offline
    return SPECIAL.sub(' ', text)


def spoken(text):
    text = ' '.join(CONTROL.sub(' ', text).split())
    if len(text) <= MAX_REPLY_TEXT:
        return text
    return text[:MAX_REPLY_TEXT].rsplit(' ', 1)[0]


def _calls(raw, tools):
    parameters = {tool['function']['name']: tool['function']['parameters'] for tool in tools}
    if len(raw) > MAX_CALLS:
        raise Offline
    calls = []
    for call in raw:
        name, arguments = call.name, call.arguments
        if not isinstance(name, str) or name not in parameters:
            raise Offline
        if isinstance(arguments, str):
            arguments = _json(arguments) if arguments.strip() else {}
        if not isinstance(arguments, dict) or not conforms(arguments, parameters[name]):
            raise Offline
        calls.append({'name': name, 'args': arguments})
    return calls


def _count(value):
    return value if type(value) is int and value >= 0 else None


def result(data: Completion, request, prompt_tokens):
    """Check adapter output before returning the strict infer reply (without `ms`)."""
    output = request['format']
    if data.calls and (output != 'native' or data.truncated):
        raise Offline  # Tool calls were not offered, or may be cut off.
    text = visible(data.content)
    calls = _calls(data.calls, request['tools'])
    if output == 'json':
        if data.truncated:
            raise Offline
        value = _json(text)
        if not conforms(value, request['schema']):
            raise Offline
        text = json.dumps(value, ensure_ascii=False, separators=(',', ':'))
        if len(text) > MAX_REPLY_TEXT:
            raise Offline
    else:
        text = spoken(text)
    if not text and not calls:
        raise Offline
    reply = {'text': text, 'calls': calls,
             'inputTokens': _count(data.input_tokens) or prompt_tokens,
             'outputTokens': _count(data.output_tokens) or 0}
    if len(json.dumps(reply, separators=(',', ':'))) > MAX_REPLY_BYTES:
        raise Offline
    return reply


# ---------------------------------------------------------------------------- budgeting

def output_tokens(request):
    return request['maxTokens'] + (THINKING_TOKENS if request['thinking'] else 0)


def fit(count, messages, budget):
    """Drop the oldest history turns until the prompt fits the budget. The system prompt and
    the final user turn are never dropped; history always restarts on a user turn."""
    head = 1 if messages[0]['role'] == 'system' else 0
    while True:
        tokens = count(messages)
        if tokens <= budget:
            return messages, tokens
        history = messages[head:-1]
        if not history:
            raise Invalid
        chars = sum(len(message['content']) for message in messages)
        excess = (tokens - budget) * chars / tokens
        drop = dropped = 0
        while drop < len(history) and (drop == 0 or dropped < excess):
            dropped += len(history[drop]['content'])
            drop += 1
        while drop < len(history) and history[drop]['role'] != 'user':
            drop += 1
        messages = messages[:head] + history[drop:] + messages[-1:]


def infer(runtime: InferenceRuntime, request, deadline):
    """Apply the same capability, context and result checks regardless of adapter."""
    profile = runtime.profile
    if ((request['thinking'] and not profile.thinking) or (request['tools'] and not profile.native_tools)
            or (request['format'] == 'json' and not profile.json_schema)):
        raise Invalid
    budget = min(request['context'], runtime.context, profile.contexts[-1]) - output_tokens(request)
    messages, tokens = fit(lambda items: runtime.prompt_tokens(request, items, budget, deadline),
                           request['messages'], budget)
    return result(runtime.generate(request, messages, deadline), request, tokens)

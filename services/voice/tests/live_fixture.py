"""Test-only profile and adapter. Neither is installed or selectable by the service."""

from hashlib import sha256
import sys

from live_inference import Completion
from live_models import Asset, ModelProfile

FIXTURE_MODEL = ModelProfile(
    id='fixture-it-q8', family='fixture', quantization='Q8',
    artifact=Asset('https://example.invalid/fixture.gguf', sha256(b'model').hexdigest(), 5),
    template='builtin', native_tools=False, json_schema=False, thinking=False,
    min_memory_mib=1024, context_memory_mib=((4096, 0), (8192, 1024)),
)


class FixtureRuntime:
    """Non-HTTP adapter with a short-lived child to exercise the real serve lifecycle."""

    def __init__(self):
        self.profile = FIXTURE_MODEL
        self.context = self.profile.context_ceiling(1024)
        self.chats = []
        self.budgets = []

    def command(self):
        return [sys.executable, '-I', '-B', '-c', 'import time; time.sleep(1.5)']

    def environment(self):
        return {}

    def healthy(self):
        return True

    def complete(self, messages, max_tokens, timeout, labels=None):
        self.chats.append((max_tokens, timeout, labels))
        return 'chat' if labels else 'Hello!'

    def prompt_tokens(self, request, messages, budget, deadline):
        self.budgets.append(budget)
        return sum(len(message['content']) for message in messages)

    def generate(self, request, messages, deadline):
        return Completion('<think>private</think> Echo: ' + messages[-1]['content'], output_tokens=2)

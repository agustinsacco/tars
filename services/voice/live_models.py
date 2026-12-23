"""Trusted, package-pinned Live model profiles. No discovery or runtime selection."""

from dataclasses import dataclass
import re

# The private infer protocol accepts these budgets. A profile can impose a lower ceiling.
CONTEXTS = (4096, 8192, 16384, 32768)


@dataclass(frozen=True)
class Asset:
    url: str
    digest: str
    size: int

    def __post_init__(self):
        # Cache, staging and runtime paths all use the same single literal basename.
        if (not re.fullmatch(r'https://[A-Za-z0-9.-]+/(?:[A-Za-z0-9_.-]+/)*[A-Za-z0-9][A-Za-z0-9_.-]{0,199}', self.url)
                or any(part in ('.', '..') for part in self.url.split('/'))
                or not re.fullmatch('[a-f0-9]{64}', self.digest) or type(self.size) is not int or self.size <= 0):
            raise ValueError('invalid pinned asset')

    @property
    def name(self):
        return self.url.rsplit('/', 1)[1]


@dataclass(frozen=True)
class ModelProfile:
    id: str
    family: str
    quantization: str
    artifact: Asset
    template: str
    native_tools: bool
    json_schema: bool
    thinking: bool
    min_memory_mib: int
    # (supported context tokens, available MiB before loading), smallest first.
    context_memory_mib: tuple[tuple[int, int], ...]

    def __post_init__(self):
        if (not re.fullmatch('[a-z0-9][a-z0-9_-]{0,63}', self.id) or not self.family or not self.quantization
                or not isinstance(self.artifact, Asset) or self.template not in ('embedded-jinja', 'builtin')
                or any(type(flag) is not bool for flag in (self.native_tools, self.json_schema, self.thinking))
                or type(self.min_memory_mib) is not int or self.min_memory_mib <= 0
                or not self.context_memory_mib or self.context_memory_mib[0] != (CONTEXTS[0], 0)):
            raise ValueError('invalid model profile')
        previous = minimum = -1
        for tokens, needed in self.context_memory_mib:
            if (type(tokens) is not int or tokens not in CONTEXTS or tokens <= previous
                    or type(needed) is not int or needed <= minimum):
                raise ValueError('invalid model context')
            previous, minimum = tokens, needed

    @property
    def contexts(self):
        return tuple(tokens for tokens, _ in self.context_memory_mib)

    def describe(self):
        """Non-secret packaged capabilities, not a claim about a running process."""
        return dict(id=self.id, quantization=self.quantization, nativeTools=self.native_tools,
                    thinking=self.thinking, maxContext=self.contexts[-1], minimumMiB=self.min_memory_mib)

    def context_ceiling(self, available_mib):
        return next((tokens for tokens, needed in reversed(self.context_memory_mib) if available_mib >= needed),
                    CONTEXTS[0])


DEFAULT_MODEL = ModelProfile(
    id='gemma-4-e4b-it-q4_0', family='gemma-4', quantization='Q4_0',
    artifact=Asset('https://huggingface.co/ggml-org/gemma-4-E4B-it-GGUF/resolve/'
                   '8903cb408c7df39cde2ed15fac397e6d7be92951/gemma-4-E4B-it-Q4_0.gguf',
                   'a555b900214b477d8880e7832e0b8925e139b0159640036b09fe472b6f2097f2', 4590807392),
    template='embedded-jinja', native_tools=True, json_schema=True, thinking=True,
    min_memory_mib=10 * 1024,
    context_memory_mib=((4096, 0), (8192, 6144), (16384, 7168), (32768, 8192)),
)

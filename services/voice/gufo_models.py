"""Only the local artifacts consumed by Gufo's Qwen3-TTS 12Hz 1.7B loader."""
import os
from urllib.parse import urlsplit
import urllib.request

from provision import verify, VerificationError

# The five shared files match Gufo v0.43.0 src/models/qwen3_tts/models.lock.json.
SHARED = (
    ('merges.txt', 1671839, '599bab54075088774b1733fde865d5bd747cbcc7a547c5bc12610e874e26f5e3'),
    ('vocab.json', 2776833, 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910'),
    ('tokenizer_config.json', 7344, 'dc3c31c3bdaedd5016382bb3cbe07323026775ad51f5a4fb564505992ae4a670'),
    ('speech_tokenizer/config.json', 2336, 'ee65bb901c876664ab8707c487157aa1a6ee57c65969b28fb5ec9dc211e68167'),
    ('speech_tokenizer/model.safetensors', 682293092, '836b7b357f5ea43e889936a3709af68dfe3751881acefe4ecf0dbd30ba571258'),
)
MODELS = {
    'base': ('Base', 'fd4b254389122332181a7c3db7f27e918eec64e3', SHARED + (
        ('config.json', 4494, 'b4f01752d15a488abde3e1ab44723ae4f4b9e68a4037257b098b3737893cc1f9'),
        ('model.safetensors', 3857413744, '38fc7fc51c5e776e840414b6fd443962e9411b9654888fd7913e4da643cb857c'),
    )),
    'custom': ('CustomVoice', '0c0e3051f131929182e2c023b9537f8b1c68adfe', SHARED + (
        ('config.json', 4908, '17a07f527a1c25ea30b4e023a184482a23d3e279d697b1dc81b1bde498d29cf9'),
        ('model.safetensors', 3833402552, '38b1d5971bdbd982b561cccec982669a53b0537c3cf5e9bd4778ed07bb2f5137'),
    )),
    'design': ('VoiceDesign', '5ecdb67327fd37bb2e042aab12ff7391903235d3', SHARED + (
        ('config.json', 4421, 'aecd2cc4c1fe9edef1cb7ca7c401685a43879ad43f3f9e883f1c6760b61731e0'),
        ('model.safetensors', 3833402552, '391e8db219f292c515297cdceeb43e4eae67cdde35fa57e79a6a8a532fca0522'),
    )),
}


class PublicHubRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urlsplit(newurl)
        if (url.scheme != 'https' or url.username is not None or url.port not in (None, 443)
                or not (url.hostname == 'huggingface.co' or (url.hostname or '').endswith(('.huggingface.co', '.hf.co')))):
            raise VerificationError()
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def present(folder, engine):
    try:
        for name, size, _ in MODELS[engine][2]:
            path = folder / name
            if path.resolve() != path or not path.is_file() or path.stat().st_size != size:
                return False
        return True
    except OSError:
        return False


def prepare(folder, engine, *, install):
    variant, revision, files = MODELS[engine]
    base = f'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-{variant}/resolve/{revision}/'
    if install:
        hub = urllib.request.build_opener(urllib.request.ProxyHandler({}), PublicHubRedirect())
    for name, size, digest in files:
        path = folder / name
        if path.resolve() != path:
            raise VerificationError()
        if path.is_file():
            with path.open('rb') as source:
                verify(source, size, digest)
            continue
        if not install:
            raise VerificationError()
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        partial = path.with_suffix(path.suffix + '.part')
        partial.unlink(missing_ok=True)
        try:
            with hub.open(base + name, timeout=60) as source, partial.open('xb') as output:
                verify(source, size, digest, output)
            os.link(partial, path)
        finally:
            partial.unlink(missing_ok=True)

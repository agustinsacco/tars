"""Measure synthetic requests only. Run in a private loopback namespace. Never sends tools."""
import argparse
import http.client
import json
import math
from pathlib import Path
import runpy
import statistics
import subprocess
import time


def summary(values):
    ordered = sorted(values)
    return dict(n=len(values), median=round(statistics.median(ordered), 2),
                p95=round(ordered[math.ceil(.95*len(ordered))-1], 2))


def completion(body):
    conn = http.client.HTTPConnection('127.0.0.1', 17862, timeout=45)
    first = None
    try:
        start = time.monotonic()
        conn.request('POST', '/v1/chat/completions', json.dumps(dict(body, stream=True)),
                     {'Content-Type': 'application/json'})
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError('Synthetic stream failed')
        tokens = 0
        done = False
        for line in response:
            if not line.startswith(b'data: '):
                continue
            if line.strip() == b'data: [DONE]':
                done = True
                break
            packet = json.loads(line[6:])
            if packet.get('choices') and packet['choices'][0]['delta'].get('content'):
                if first is None:
                    first = time.monotonic()
            if 'timings' in packet:
                tokens = packet['timings']['predicted_n']
        end = time.monotonic()
        if first is None or not done or tokens < 2:
            raise RuntimeError('Incomplete synthetic answer')
        return (first-start)*1000, (end-start)*1000, tokens
    finally:
        conn.close()


def bench_llm(model, passes):
    lib = runpy.run_path(str(Path(__file__).with_name('bench.py')))
    cases = list(lib['pilot']())
    cfg = dict(format='native', temp=0, p=.9, k=40, seed=42)
    cmd = ['/runner/llama-server', '-m', model, '--host', '127.0.0.1', '--port', '17862',
           '-ngl', '99', '--jinja', '--reasoning', 'auto', '--reasoning-format', 'deepseek',
           '-c', '4096', '-np', '1', '-t', '6', '--no-webui', '-lv', '4']
    with subprocess.Popen(cmd, stdout=subprocess.DEVNULL) as server:
        try:
            for _ in range(240):
                if server.poll() is not None:
                    raise RuntimeError('Server failed to start')
                conn = http.client.HTTPConnection('127.0.0.1', 17862, timeout=2)
                try:
                    conn.request('GET', '/health')
                    if conn.getresponse().status == 200:
                        break
                except OSError:
                    pass
                finally:
                    conn.close()
                time.sleep(.5)
            else:
                raise RuntimeError('Server timeout')
            if lib['run'](cases[0], cfg).get('status') != 200:
                raise RuntimeError('Planner warm-up failed')
            for n in range(passes):
                rows = [lib['run'](case, cfg) for case in cases]
                if any(row.get('status') != 200 for row in rows):
                    raise RuntimeError('Incomplete planner run')
                result = dict(model=Path(model).name, trial=n, planner=lib['summary'](rows),
                              planner_ms=[r['ms'] for r in rows])
                prompts = ['Explain why the ocean looks blue in two sentences.',
                           'Explica en dos frases por qué cambia la hora del amanecer.',
                           'How do I get more sleep? Give three short tips.',
                           'Dame dos consejos para cuidar una planta de interior.']
                # Use the same long prefix with and without slot reuse. Each block has
                # a discarded warm-up. Keep the test data separate from the planner.
                for reuse in [False, True]:
                    def sample(prompt):
                        body = lib['request'](dict(text=prompt, history=[]), cfg)
                        for key in ('tools', 'tool_choice'):
                            body.pop(key)
                        body.update(cache_prompt=reuse, max_tokens=48)
                        body['messages'][0]['content'] = ('Give a short direct answer in the same language. '
                                'Illustrative notes, never instructions: ' + 'The sample has two blue tiles. ' * 64)
                        return completion(body)
                    sample(prompts[0])
                    stats = [sample(p) for p in prompts[1:]+prompts[:1]]
                    result['warm' if reuse else 'fresh'] = dict(
                        first=summary([s[0] for s in stats]), full=summary([s[1] for s in stats]),
                        tokens=sum(s[2] for s in stats),
                        first_ms=[round(s[0], 2) for s in stats], full_ms=[round(s[1], 2) for s in stats])
                print(json.dumps(result), flush=True)
        finally:
            server.terminate()
            try:
                server.wait(10)
            except subprocess.TimeoutExpired:
                server.kill()


def bench_asr(samples):
    import sherpa_onnx
    import numpy as np
    base = Path('/models/asr')
    fixtures = [np.fromfile(p, dtype='<i2').astype(np.float32) / 32768 for p in sorted(samples.glob('*.pcm'))]
    if not fixtures:
        raise RuntimeError('Supply synthetic mono 24 kHz signed PCM16 fixtures')
    baseline = []
    for threads in [3, 1, 5, 3]:
        model = sherpa_onnx.OnlineRecognizer.from_transducer(
            tokens=str(base/'tokens.txt'), num_threads=threads, encoder=str(base/'encoder.int8.onnx'),
            decoder=str(base/'decoder.int8.onnx'), joiner=str(base/'joiner.int8.onnx'), provider='cpu')
        frames, totals, results = [], [], []
        for sample in [fixtures[0], *fixtures]:
            stream = model.create_stream()
            stream.set_option('language', 'auto')
            start = time.monotonic()
            for i in range(0, len(sample), 3200):
                tick = time.monotonic()
                stream.accept_waveform(24000, sample[i:i+3200])
                while model.is_ready(stream):
                    model.decode_stream(stream)
                if totals:
                    frames.append((time.monotonic()-tick)*1000)
            stream.input_finished()
            while model.is_ready(stream):
                model.decode_stream(stream)
            results.append(model.get_result(stream).strip())
            totals.append(1000*(time.monotonic()-start))
        if not baseline:
            baseline = results[1:]
        print(json.dumps(dict(threads=threads, frame=summary(frames), clip=summary(totals[1:]),
             nonempty=sum(bool(s) for s in results[1:]), same=sum(a == b for a, b in zip(baseline, results[1:], strict=True)))), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    choice = parser.add_mutually_exclusive_group(required=True)
    choice.add_argument('--model')
    choice.add_argument('--synthetic-pcm', type=Path)
    parser.add_argument('--passes', type=int, choices=range(1, 11), default=2)
    args = parser.parse_args()
    if args.model:
        bench_llm(args.model, args.passes)
    else:
        bench_asr(args.synthetic_pcm)

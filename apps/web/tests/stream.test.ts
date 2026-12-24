import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Client } from '../src/api.ts';
import { playSpeechStream, playStudioPreview } from '../src/stream.ts';

const pcm = Buffer.from([0, 128, 0, 0, 255, 127]).toString('base64');
const packet = { id: 'stream', pcm, done: false };
const done = { ...packet, done: true, pcm: '' };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function client(
    request: (path: string, method: string, body: unknown, signal?: AbortSignal) => Promise<unknown>
) {
    return { request } as Client;
}

class Source {
    playbackRate = { value: 1 };
    startAt?: number;
    stopped = false;
    disconnected = false;
    onended?: () => void;
    connect() {}
    start(at: number) {
        this.startAt = at;
    }
    stop() {
        this.stopped = true;
    }
    disconnect() {
        this.disconnected = true;
    }
}
class Audio {
    currentTime = 1;
    samples: Float32Array[] = [];
    sources: Source[] = [];
    createBuffer(channels: number, length: number, rate: number) {
        assert.equal(channels, 1);
        assert.equal(rate, 24000);
        const data = new Float32Array(length);
        this.samples.push(data);
        return { duration: length / rate, length, getChannelData: () => data };
    }
    createBufferSource() {
        const source = new Source();
        this.sources.push(source);
        return source;
    }
}

test('schedules signed little-endian PCM before the next read and drains all clips', async () => {
    const audio = new Audio();
    const signal = new AbortController().signal;
    const paths: string[] = [];
    const api = client(async (path, method, body, requestSignal) => {
        assert.equal(method, 'POST');
        assert.equal(requestSignal, signal);
        assert.equal(audio.sources.length, paths.length);
        paths.push(path);
        if (path === 'studio/stream') assert.deepEqual(body, { text: 'hello', preview: undefined });
        else assert.deepEqual(body, { id: packet.id });
        return paths.length < 3 ? packet : done;
    });
    let finished = false;
    const playing = playSpeechStream(api, 'hello', signal, audio as unknown as AudioContext, {
        speed: 1
    }).then(() => (finished = true));
    await tick();
    assert.deepEqual(paths, ['studio/stream', 'studio/next', 'studio/next']);
    assert.deepEqual([...audio.samples[0]], [-1, 0, 32767 / 32768]);
    const [first, second] = audio.sources;
    assert.equal(second.startAt, first.startAt! + 3 / 24000);
    first.onended!();
    await tick();
    assert.equal(finished, false);
    second.onended!();
    await playing;
    assert.ok(first.disconnected && second.disconnected);
});

test('talks faster without a higher pitch: the audio gets shorter, not resampled', async () => {
    const audio = new Audio();
    const tone = Buffer.alloc(9600);
    for (let i = 0; i < 4800; i++) tone.writeInt16LE(9000 * Math.sin(i / 20), 2 * i);
    const replies = [{ ...packet, pcm: tone.toString('base64') }, done];
    const playing = playSpeechStream(
        client(async () => replies.shift()),
        'hello',
        new AbortController().signal,
        audio as unknown as AudioContext,
        { speed: 1.25 }
    );
    await tick();
    for (const source of audio.sources) {
        assert.equal(source.playbackRate.value, 1);
        source.onended!();
    }
    await playing;
    assert.equal(
        audio.samples.reduce((sum, { length }) => sum + length, 0),
        4800 / 1.25
    );
});

test('preview abort cancels the pending broker read and stops every scheduled clip without waiting for a reply', async () => {
    const controller = new AbortController();
    const audio = new Audio();
    let closed = 0;
    const profile = { engine: 'design', speaker: 'ryan', seed: 1, instructions: 'quiet' } as const;
    const paths: string[] = [];
    const cancellations: unknown[] = [];
    const api = client(async (path, _method, body, signal) => {
        paths.push(path);
        if (path === 'studio/stream') assert.deepEqual(body, { text: 'test', preview: profile });
        if (path === 'studio/cancel') {
            cancellations.push({ body, signal });
            return done;
        }
        if (paths.length <= 2) return packet;
        assert.ok(signal);
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
        signal.throwIfAborted();
    });
    const previous = globalThis.AudioContext;
    globalThis.AudioContext = class {
        constructor() {
            return Object.assign(audio, {
                async resume() {},
                async close() {
                    closed++;
                }
            });
        }
    } as unknown as typeof AudioContext;
    try {
        const playing = playStudioPreview(api, profile, 'test', controller.signal);
        await tick();
        controller.abort();
        assert.equal(audio.sources.length, 2);
        assert.ok(audio.sources.every((clip) => clip.stopped && clip.disconnected));
        await assert.rejects(playing, { name: 'AbortError' });
        assert.deepEqual(paths, ['studio/stream', 'studio/next', 'studio/next', 'studio/cancel']);
        assert.deepEqual(cancellations, [{ body: { id: packet.id }, signal: undefined }]);
        assert.equal(closed, 1);
    } finally {
        if (previous) globalThis.AudioContext = previous;
        else Reflect.deleteProperty(globalThis, 'AudioContext');
    }
});

test('rejects corrupted or swapped packets and cancels only the original stream', async () => {
    for (const invalid of [
        { ...packet, id: 'other' },
        { ...packet, pcm: 'AA==' }
    ]) {
        const audio = new Audio();
        const cancelled: unknown[] = [];
        const api = client(async (path, _method, body) => {
            if (path === 'studio/stream') return packet;
            if (path === 'studio/next') return invalid;
            cancelled.push(body);
        });
        await assert.rejects(
            playSpeechStream(
                api,
                'test',
                new AbortController().signal,
                audio as unknown as AudioContext,
                {}
            ),
            /Invalid speech/
        );
        assert.deepEqual(cancelled, [{ id: packet.id }]);
        assert.ok(audio.sources[0].stopped && audio.sources[0].disconnected);
    }
});

test('interrupt while final packet drains disconnects audio immediately and never cancels a completed stream', async () => {
    const controller = new AbortController();
    const audio = new Audio();
    let connected = false;
    const meter = {
        connect: () => (connected = true),
        disconnect: () => (connected = false)
    } as unknown as AnalyserNode;
    const paths: string[] = [];
    const api = client(async (path) => {
        paths.push(path);
        return { ...packet, done: true };
    });
    const playing = playSpeechStream(
        api,
        'test',
        controller.signal,
        audio as unknown as AudioContext,
        {
            meter
        }
    );
    await tick();
    assert.equal(connected, true);
    controller.abort();
    assert.equal(connected, false);
    assert.ok(audio.sources[0].stopped && audio.sources[0].disconnected);
    await assert.rejects(playing, { name: 'AbortError' });
    assert.deepEqual(paths, ['studio/stream']);
});

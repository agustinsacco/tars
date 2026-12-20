import { afterEach, describe, expect, it, vi } from 'vitest';
import { cancelSpeechStreams, handleSpeechStream, type Renderer } from '../voice/stream.js';

const home = '/test/voice';
const other = '/other/voice';
const sample: Renderer = async function* () {
    yield Buffer.from([1, 2]);
    yield Buffer.from([3, 4]);
};
function request(
    action: string,
    body: unknown,
    { deviceId = 'phone', root = home, signal = new AbortController().signal, render = sample } = {}
) {
    return handleSpeechStream(
        root,
        'POST',
        `/v2/studio/${action}`,
        body,
        { deviceId, signal },
        render
    );
}

describe('handleSpeechStream', () => {
    afterEach(() => {
        cancelSpeechStreams(home);
        cancelSpeechStreams(other);
        vi.useRealTimers();
    });

    it('returns the first PCM immediately, aligns split samples and bounds each JSON packet', async () => {
        const preview = { engine: 'design', seed: 42 };
        const calls: unknown[] = [];
        const render: Renderer = async function* (text, profile) {
            calls.push(text, profile);
            yield Buffer.from([1, 2, 3]);
            calls.push('more');
            yield Buffer.from([4]);
            yield Buffer.alloc(12_002, 5);
        };
        let packet = await request('stream', { text: ` ${'🗣'.repeat(240)} `, preview }, { render });
        expect(calls).toEqual(['🗣'.repeat(240), preview]);
        expect(packet.pcm).toBe('AQI=');
        const { id } = packet;
        const audio: Buffer[] = [];
        while (!packet.done) {
            const bytes = Buffer.from(packet.pcm, 'base64');
            expect(bytes.length).toBeLessThanOrEqual(12_000);
            expect(bytes.length % 2).toBe(0);
            audio.push(bytes);
            packet = await request('next', { id });
        }
        expect(packet).toEqual({ id, pcm: '', done: true });
        expect(Buffer.concat(audio)).toEqual(
            Buffer.concat([Buffer.from([1, 2, 3, 4]), Buffer.alloc(12_002, 5)])
        );
        await expect(request('next', { id })).rejects.toMatchObject({ status: 404 });
    });

    it('rejects invalid requests before rendering without echoing request data', async () => {
        const render = vi.fn(sample);
        for (const body of [
            null,
            { text: ' ' },
            { text: '\ud800' },
            { text: 'a'.repeat(241) },
            { text: 'x', private: 'secret' }
        ])
            await expect(request('stream', body, { render })).rejects.toMatchObject({
                status: 400,
                message: 'Expected 1–240 characters for speech'
            });
        await expect(
            request('stream', { text: 'x' }, { deviceId: '', render })
        ).rejects.toMatchObject({ status: 401 });
        await expect(
            request('stream', { text: 'x' }, { signal: AbortSignal.abort(), render })
        ).rejects.toMatchObject({ status: 503 });
        expect(render).not.toHaveBeenCalled();
    });

    it('fences both reads and cancellation by authenticated device and home, including between requests', async () => {
        const { id } = await request('stream', { text: 'private' });
        const tablet = await request('stream', { text: 'other' }, { deviceId: 'tablet' });
        for (const action of ['next', 'cancel']) {
            for (const options of [{ deviceId: 'tablet' }, { root: other }])
                await expect(request(action, { id }, options)).rejects.toMatchObject({
                    status: 404
                });
        }
        await expect(request('stream', { text: 'busy' }, { root: other })).rejects.toMatchObject({
            status: 429
        });
        cancelSpeechStreams(home, 'tablet');
        await expect(
            request('next', { id: tablet.id }, { deviceId: 'tablet' })
        ).rejects.toMatchObject({ status: 404 });
        expect(await request('next', { id })).toEqual({ id, pcm: 'AwQ=', done: false });
        cancelSpeechStreams(home);
        await expect(request('next', { id })).rejects.toMatchObject({ status: 404 });
    });

    it('fences concurrent reads, cancels a blocked renderer and rejects late audio', async () => {
        let resume!: () => void;
        let aborted = false;
        const render: Renderer = async function* (_text, _preview, signal) {
            signal.addEventListener('abort', () => (aborted = true));
            yield Buffer.alloc(2);
            await new Promise<void>((resolve) => (resume = resolve));
            yield Buffer.alloc(2);
        };
        const { id } = await request('stream', { text: 'hello' }, { render });
        const pending = request('next', { id });
        await expect(request('next', { id })).rejects.toMatchObject({ status: 409 });
        expect(await request('cancel', { id })).toEqual({ id, pcm: '', done: true });
        await expect(pending).rejects.toMatchObject({ status: 503 });
        expect(aborted).toBe(true);
        resume();
        await expect(request('next', { id })).rejects.toMatchObject({ status: 404 });
    });

    it('aborts rendering on initial disconnect, mid-stream disconnect, idle timeout and read timeout', async () => {
        vi.useFakeTimers();
        const signals: AbortSignal[] = [];
        const render: Renderer = async function* (text, _preview, signal) {
            signals.push(signal);
            if (text === 'ready') yield Buffer.alloc(2);
            await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
        };
        const initial = new AbortController();
        const first = request('stream', { text: 'wait' }, { render, signal: initial.signal });
        initial.abort();
        await expect(first).rejects.toMatchObject({ status: 503 });
        const { id } = await request('stream', { text: 'ready' }, { render });
        const next = new AbortController();
        const second = request('next', { id }, { signal: next.signal });
        next.abort();
        await expect(second).rejects.toMatchObject({ status: 503 });
        const idle = await request('stream', { text: 'ready' }, { render });
        const stalled = request('stream', { text: 'wait' }, { render });
        vi.advanceTimersByTime(15_000);
        await expect(stalled).rejects.toMatchObject({ status: 503 });
        await expect(request('next', { id: idle.id })).rejects.toMatchObject({ status: 404 });
        expect(signals.map((s) => s.aborted)).toEqual([true, true, true, true]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('closes the renderer at the hard deadline even when a device keeps pulling', async () => {
        vi.useFakeTimers();
        let closed = false;
        const render: Renderer = async function* () {
            try {
                while (true) yield Buffer.alloc(2);
            } finally {
                closed = true;
            }
        };
        const { id } = await request('stream', { text: 'hello' }, { render });
        for (let n = 1; n < 9; n++) {
            vi.advanceTimersByTime(10_000);
            expect((await request('next', { id })).done).toBe(false);
        }
        await vi.advanceTimersByTimeAsync(10_000);
        expect(closed).toBe(true);
        await expect(request('next', { id })).rejects.toMatchObject({ status: 404 });
        expect(vi.getTimerCount()).toBe(0);
    });

    it('sanitizes renderer failures and rejects empty, truncated and oversized PCM without leaking slots', async () => {
        const fail = () => {
            throw Error('private text & backend diagnostics');
        };
        const failures: Renderer[] = [
            fail,
            async function* () {
                yield Buffer.alloc(1);
            },
            async function* () {
                yield Buffer.alloc(30 * 48_000 + 2);
            },
            async function* () {
                yield Buffer.alloc(0);
            }
        ];
        const unavailable = { status: 503, message: 'Speech unavailable' };
        for (const render of failures)
            await expect(request('stream', { text: 'private' }, { render })).rejects.toMatchObject(
                unavailable
            );
        const { id } = await request(
            'stream',
            { text: 'private' },
            {
                render: async function* () {
                    yield Buffer.alloc(2);
                    fail();
                }
            }
        );
        await expect(request('next', { id })).rejects.toMatchObject(unavailable);
        await expect(request('next', { id })).rejects.toMatchObject({ status: 404 });
    });
});

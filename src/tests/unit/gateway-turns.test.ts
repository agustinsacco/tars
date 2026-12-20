import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hmacHex } from '../../gateway/gateway-secrets.js';
import { GatewayStore, gatewayDatabasePath } from '../../gateway/gateway-store.js';
import {
    FAILED_NOTICE,
    GatewayTurns,
    INTERRUPTED_NOTICE,
    TIMEOUT_NOTICE
} from '../../gateway/gateway-turns.js';
import {
    GatewayError,
    type Attachment,
    type GatewayRun,
    type LiveTurn
} from '../../gateway/gateway-types.js';

// 2x2 red images with metadata preceding the JPEG frame.
const png: Attachment = {
    name: 'photo.png',
    mime: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg=='
};
const jpeg: Attachment = {
    name: 'photo.jpg',
    mime: 'image/jpeg',
    data: '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYxLjMuMTAwAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAGBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAIAAgMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsAUX9//9k='
};
const document: Attachment = {
    name: 'diary.txt',
    mime: 'text/plain',
    data: Buffer.from('undisclosed excerpt').toString('base64')
};

function pngOfSize(size: number): Attachment {
    const image = Buffer.from(png.data, 'base64');
    const chunk = Buffer.alloc(size - image.length);
    chunk.writeUInt32BE(chunk.length - 12);
    chunk.write('paDd', 4);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
    return {
        ...png,
        data: Buffer.concat([image.subarray(0, 33), chunk, image.subarray(33)]).toString('base64')
    };
}

function gatewayBytes(home: string): string {
    const directory = path.dirname(gatewayDatabasePath(home));
    return fs
        .readdirSync(directory)
        .map((file) => fs.readFileSync(path.join(directory, file)).toString('latin1'))
        .join('');
}

const homes: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

interface Deferred {
    resolve: (value: string) => void;
    reject: (error: unknown) => void;
    signal: AbortSignal;
    text: string;
    isPrivate: boolean;
    live?: LiveTurn;
}

/** A run whose calls stay pending until the test settles them or, unless stubborn, abort. */
function controllableRun(stubborn = false): { run: GatewayRun; calls: Deferred[] } {
    const calls: Deferred[] = [];
    const run: GatewayRun = (text, signal, isPrivate, _effect, _voice, live) =>
        new Promise<string>((resolve, reject) => {
            calls.push({ resolve, reject, signal, text, isPrivate, live });
            if (!stubborn) signal.addEventListener('abort', () => reject(signal.reason));
        });
    return { run, calls };
}

function setup(run: GatewayRun, options: ConstructorParameters<typeof GatewayTurns>[2] = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-gateway-turns-'));
    homes.push(home);
    const store = new GatewayStore(gatewayDatabasePath(home));
    const devices = ['Phone', 'Laptop'].map((name) => {
        const started = store.startPairing(store.createInvite().code, name)!;
        store.decidePairing(started.id, 'approve');
        const claim = store.claimPairing(started.id, started.secret);
        if (claim.kind !== 'issued') throw new Error('not issued');
        return claim.deviceId;
    });
    const turns = new GatewayTurns(store, run, options);
    cleanups.push(async () => {
        await turns.stop();
        store.close();
    });
    return { home, store, turns, phone: devices[0], laptop: devices[1] };
}

async function until(check: () => boolean): Promise<void> {
    await vi.waitFor(() => {
        if (!check()) throw new Error('condition not met');
    });
}

function statusOf(error: unknown): number | undefined {
    return error instanceof GatewayError ? error.status : undefined;
}

function capture(fn: () => unknown): unknown {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return undefined;
}

afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe('GatewayTurns', () => {
    it('keeps Core measurements local to the submitting device and clears speculative text on tool calls', async () => {
        const { run, calls } = controllableRun();
        const { turns, phone, laptop } = setup(run);
        const id = 'turn-core-01';
        const metrics = {
            mode: 'voice' as const,
            elapsedMs: 250,
            inputTokens: 1000,
            outputTokens: 24,
            cachedTokens: 980,
            toolCalls: 1
        };
        turns.submit(phone, { id, text: 'What is scheduled?' });
        await until(() => calls.length === 1);
        calls[0].live!.update({ delta: 'speculative' });
        calls[0].live!.update({ reset: true, activity: 'Reading calendar' });
        expect(turns.view(phone, id).partial).toBeUndefined();
        calls[0].live!.complete!(metrics);
        calls[0].resolve('Complete.');
        await until(() => turns.view(phone, id).state === 'done');
        expect(turns.view(phone, id).metrics).toEqual(metrics);
        expect(turns.view(laptop, id).metrics).toBeUndefined();
        turns.fenceDevice(phone);
        expect(turns.view(phone, id).metrics).toBeUndefined();
    });
    it('runs turns one at a time and records shared replies in history', async () => {
        const { run, calls } = controllableRun();
        const { turns, store, phone } = setup(run);
        expect(turns.submit(phone, { id: 'turn-0001', text: ' first ' })).toEqual({
            view: { id: 'turn-0001', state: 'queued', text: '' },
            created: true
        });
        turns.submit(phone, { id: 'turn-0002', text: 'second' });
        await until(() => calls.length === 1);
        expect(calls[0]).toMatchObject({ text: 'first', isPrivate: false });
        expect(turns.view(phone, 'turn-0001').state).toBe('running');
        expect(turns.view(phone, 'turn-0002').state).toBe('queued');
        calls[0].resolve('one');
        await until(() => calls.length === 2);
        calls[1].resolve('two');
        await until(() => turns.view(phone, 'turn-0002').state === 'done');
        expect(turns.view(phone, 'turn-0001')).toEqual({
            id: 'turn-0001',
            state: 'done',
            text: 'one'
        });
        expect(store.listHistory(10).map((message) => message.text)).toEqual([
            'first',
            'second',
            'one',
            'two'
        ]);
    });

    it('returns the original receipt for an identical retry and rejects changed reuse', async () => {
        const { run, calls } = controllableRun();
        const { turns, phone, laptop } = setup(run);
        turns.submit(phone, { id: 'turn-same', text: 'hello' });
        await until(() => calls.length === 1);
        expect(turns.submit(phone, { id: 'turn-same', text: 'hello' })).toEqual({
            view: { id: 'turn-same', state: 'running', text: '' },
            created: false
        });
        expect(statusOf(capture(() => turns.submit(phone, { id: 'turn-same', text: 'bye' })))).toBe(
            409
        );
        expect(
            statusOf(
                capture(() =>
                    turns.submit(phone, { id: 'turn-same', text: 'hello', private: true })
                )
            )
        ).toBe(409);
        expect(
            statusOf(capture(() => turns.submit(laptop, { id: 'turn-same', text: 'hello' })))
        ).toBe(409);
        expect(calls).toHaveLength(1);
    });

    it('validates safe names, canonical base64, UTF-8, counts and byte limits before admission', () => {
        const { turns, phone, store } = setup(controllableRun().run);
        const submit = (...attachments: Attachment[]) =>
            statusOf(
                capture(() => turns.submit(phone, { id: 'turn-files', text: 'test', attachments }))
            );
        for (const name of [
            '',
            '   ',
            '.',
            '..',
            '../foo',
            'a\\b',
            'a\nb',
            '\u202ecod',
            'a'.repeat(121)
        ])
            expect(submit({ ...document, name })).toBe(400);
        for (const data of ['', 'YQ', 'YQ==\n', 'YR==', 'YQ_=', '/w==', 'YQA='])
            expect(submit({ ...document, data })).toBe(400);
        expect(submit({ ...document, mime: 'application/pdf' })).toBe(400);
        expect(submit()).toBe(400);
        expect(submit(png, png, jpeg, document, document)).toBe(400);
        const full = { ...document, data: Buffer.alloc(65536, 65).toString('base64') };
        expect(submit(full, document)).toBe(413);
        const image = pngOfSize(2 * 1024 * 1024);
        expect(submit(pngOfSize(2 * 1024 * 1024 + 1))).toBe(413);
        expect(submit(image, image, png)).toBe(413);
        expect(store.listHistory(10)).toEqual([]);
        const attachments = [png, jpeg, full, { ...png, name: 'a'.repeat(120) }];
        expect(turns.submit(phone, { id: 'turn-files', text: 'test', attachments }).created).toBe(
            true
        );
    });

    it('checks image signatures, segment lengths and nonzero bounded frame dimensions', () => {
        const { turns, phone } = setup(controllableRun().run);
        const submit = (file: Attachment, bytes: Buffer) =>
            statusOf(
                capture(() =>
                    turns.submit(phone, {
                        id: 'turn-image',
                        text: 'test',
                        attachments: [{ ...file, data: bytes.toString('base64') }]
                    })
                )
            );
        expect(submit(jpeg, Buffer.from(png.data, 'base64'))).toBe(400);
        expect(submit(png, Buffer.from(jpeg.data, 'base64'))).toBe(400);
        const p = Buffer.from(png.data, 'base64');
        expect(submit(png, p.subarray(0, 33))).toBe(400);
        p.writeUInt32BE(0, 16);
        expect(submit(png, p)).toBe(400);
        p.writeUInt32BE(2049, 16);
        expect(submit(png, p)).toBe(413);
        const j = Buffer.from(jpeg.data, 'base64');
        const sof = j.indexOf(Buffer.from([0xff, 0xc0]));
        expect(sof).toBeGreaterThan(2);
        j.writeUInt16BE(2049, sof + 5);
        expect(submit(jpeg, j)).toBe(413);
        j.writeUInt16BE(0, 4);
        expect(submit(jpeg, j)).toBe(400);
        expect(submit(jpeg, Buffer.from('ffd8ffffd9', 'hex'))).toBe(400);
    });

    it('bounds active plus queued files and releases the budget on cancellation', async () => {
        const { run, calls } = controllableRun();
        const { turns, phone, store } = setup(run);
        const image = pngOfSize(2 * 1024 * 1024);
        const submit = (index: number) =>
            turns.submit(phone, {
                id: `turn-queue-${index}`,
                text: 'hello',
                private: true,
                attachments: [image, image]
            });
        for (let i = 0; i < 4; i++) submit(i);
        await until(() => calls.length === 1);
        expect(submit(0).created).toBe(false);
        expect(statusOf(capture(() => submit(4)))).toBe(429);
        expect(store.findTurn('turn-queue-4')).toBeNull();
        await turns.cancel(phone, 'turn-queue-1');
        expect(submit(4).created).toBe(true);
        await turns.cancel(phone, 'turn-queue-0');
        expect(submit(5).created).toBe(true);
    });

    it('exposes live text only to the sender and never persists progress or attachment bytes', async () => {
        const { run, calls } = controllableRun();
        const { turns, store, phone, laptop, home } = setup(run);
        const id = 'turn-live';
        turns.submit(phone, { id, text: 'hi', attachments: [document] });
        await until(() => calls.length === 1);
        const live = calls[0].live!;
        expect(live.attachments).toEqual([document]);
        live.update({ delta: 'assistant ', activity: 'Working' });
        live.update({ delta: 'snippet', activity: 'Reading\nfile' });
        expect(turns.view(phone, id)).toEqual({
            id,
            state: 'running',
            text: '',
            partial: 'assistant snippet',
            activity: 'Reading file'
        });
        expect(turns.view(laptop, id)).toEqual({ id, state: 'running', text: '' });
        calls[0].resolve('answer');
        await until(() => turns.view(phone, id).state === 'done');
        live.update({ delta: 'late' });
        expect(turns.view(phone, id)).toEqual({ id, state: 'done', text: 'answer' });
        expect(store.listHistory(2)[0].files).toEqual([
            { name: document.name, mime: document.mime }
        ]);
        const disk = gatewayBytes(home);
        for (const secret of [
            document.data,
            'undisclosed excerpt',
            'assistant snippet',
            'Reading file'
        ])
            expect(disk).not.toContain(secret);
    });

    it('keeps private attachment identity in memory only and drops it on revocation', async () => {
        const { run, calls } = controllableRun();
        const { turns, store, phone, laptop, home } = setup(run);
        const input = {
            id: 'turn-private-files',
            text: 'inspect document',
            private: true,
            attachments: [document]
        };
        turns.submit(phone, input);
        await until(() => calls.length === 1);
        calls[0].live!.update({ delta: 'private preview' });
        expect(turns.view(phone, input.id).partial).toBe('private preview');
        expect(statusOf(capture(() => turns.view(laptop, input.id)))).toBe(404);
        calls[0].resolve('private answer');
        await until(() => turns.view(phone, input.id).state === 'done');
        expect(turns.submit(phone, input).created).toBe(false);
        for (const changes of [
            { attachments: [png] },
            { text: 'different' },
            { attachments: undefined }
        ])
            expect(statusOf(capture(() => turns.submit(phone, { ...input, ...changes })))).toBe(
                409
            );
        expect(store.findTurn(input.id)?.requestMac).toBe(
            hmacHex(store.macKey(), JSON.stringify([phone, true, input.id]))
        );
        expect(store.listHistory(10)).toEqual([]);
        const disk = gatewayBytes(home);
        for (const secret of [
            document.name,
            document.mime,
            document.data,
            input.text,
            'private preview',
            'private answer'
        ])
            expect(disk).not.toContain(secret);
        turns.fenceDevice(phone);
        expect(statusOf(capture(() => turns.submit(phone, input)))).toBe(410);
    });

    it('does not report provider errors containing attachment bytes', async () => {
        const onError = vi.fn();
        const { turns, phone } = setup(
            async () => {
                throw new Error(document.data);
            },
            { onError }
        );
        turns.submit(phone, { id: 'turn-provider', text: 'test', attachments: [document] });
        await until(() => onError.mock.calls.length > 0);
        expect(onError.mock.calls[0][1].message).toBe(FAILED_NOTICE);
    });

    it('validates turn ids and text', () => {
        const { turns, phone } = setup(controllableRun().run);
        expect(statusOf(capture(() => turns.submit(phone, { id: 'short', text: 'x' })))).toBe(400);
        expect(statusOf(capture(() => turns.submit(phone, { id: 'turn-blank', text: '  ' })))).toBe(
            400
        );
        expect(
            statusOf(
                capture(() => turns.submit(phone, { id: 'turn-long', text: 'x'.repeat(32_001) }))
            )
        ).toBe(413);
    });

    it('preserves a receipt if a cancellation arrives after the reminder committed', async () => {
        let written = false;
        const { turns, phone } = setup(async (_text, signal, _private, effect) => {
            effect!.committed();
            written = true;
            await new Promise<void>((resolve) =>
                signal.addEventListener('abort', () => resolve(), { once: true })
            );
            return 'Reminder scheduled';
        });
        turns.submit(phone, { id: 'turn-committed', text: 'Remind me in ten minutes' });
        await until(() => written);
        expect(await turns.cancel(phone, 'turn-committed')).toMatchObject({
            state: 'done',
            text: 'Reminder scheduled'
        });
    });

    it('cancels queued turns without running them and aborts running ones', async () => {
        const { run, calls } = controllableRun(true);
        const { turns, store, phone, laptop } = setup(run);
        turns.submit(phone, { id: 'turn-run', text: 'long job' });
        turns.submit(phone, { id: 'turn-wait', text: 'later' });
        await until(() => calls.length === 1);
        expect(await turns.cancel(laptop, 'turn-wait')).toEqual({
            id: 'turn-wait',
            state: 'cancelled',
            text: ''
        });
        calls[0].signal.addEventListener('abort', () => calls[0].resolve('late reply'));
        expect((await turns.cancel(phone, 'turn-run')).state).toBe('cancelled');
        expect(calls[0].signal.aborted).toBe(true);
        expect(calls).toHaveLength(1);
        expect(store.listHistory(10).map((message) => message.role)).toEqual(['user', 'user']);
        expect((await turns.cancel(phone, 'turn-run')).state).toBe('cancelled');
    });

    it('reports a run that has not stopped yet as still running', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const { run, calls } = controllableRun(true);
            const { turns, phone } = setup(run);
            turns.submit(phone, { id: 'turn-stubborn', text: 'ignore abort' });
            await until(() => calls.length === 1);
            calls[0].live!.update({ delta: 'first', activity: 'Reading' });
            const cancelling = turns.cancel(phone, 'turn-stubborn');
            calls[0].live!.update({ delta: 'late' });
            await vi.advanceTimersByTimeAsync(2000);
            expect(await cancelling).toEqual({ id: 'turn-stubborn', state: 'running', text: '' });
            calls[0].resolve('finished anyway');
            await until(() => turns.view(phone, 'turn-stubborn').state === 'cancelled');
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps private turns in memory, visible only to their device', async () => {
        const { run, calls } = controllableRun();
        const { turns, store, home, phone, laptop } = setup(run);
        turns.submit(phone, { id: 'turn-private', text: 'my secret question', private: true });
        await until(() => calls.length === 1);
        expect(calls[0].isPrivate).toBe(true);
        calls[0].resolve('my secret answer');
        await until(() => turns.view(phone, 'turn-private').state === 'done');
        expect(turns.view(phone, 'turn-private').text).toBe('my secret answer');
        expect(statusOf(capture(() => turns.view(laptop, 'turn-private')))).toBe(404);
        await expect(turns.cancel(laptop, 'turn-private')).rejects.toMatchObject({ status: 404 });
        expect(store.listHistory(10)).toEqual([]);
        expect(gatewayBytes(home)).not.toContain('my secret');
    });

    it('expires private replies after the retention window', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const { run, calls } = controllableRun();
            const { turns, phone } = setup(run, { privateRetentionMs: 1000 });
            turns.submit(phone, { id: 'turn-ephemeral', text: 'x', private: true });
            await until(() => calls.length === 1);
            calls[0].resolve('y');
            await until(() => turns.view(phone, 'turn-ephemeral').state === 'done');
            await vi.advanceTimersByTimeAsync(1000);
            expect(statusOf(capture(() => turns.view(phone, 'turn-ephemeral')))).toBe(410);
        } finally {
            vi.useRealTimers();
        }
    });

    it('fails with a generic notice and reports the error privately', async () => {
        const onError = vi.fn();
        const { turns, phone } = setup(() => Promise.reject(new Error('provider exploded')), {
            onError
        });
        turns.submit(phone, { id: 'turn-fail', text: 'x' });
        await until(() => turns.view(phone, 'turn-fail').state === 'failed');
        expect(turns.view(phone, 'turn-fail').text).toBe(FAILED_NOTICE);
        expect(onError).toHaveBeenCalledWith('turn-fail', expect.any(Error), false);
    });

    it('aborts and fails a turn that exceeds its deadline', async () => {
        const { run, calls } = controllableRun();
        const { turns, phone } = setup(run, { timeoutMs: 20 });
        turns.submit(phone, { id: 'turn-slow', text: 'x' });
        await until(() => calls.length === 1);
        await until(() => turns.view(phone, 'turn-slow').state === 'failed');
        expect(turns.view(phone, 'turn-slow').text).toBe(TIMEOUT_NOTICE);
    });

    it('fences a revoked device: queued work cancelled, running work aborted, private dropped', async () => {
        const { run, calls } = controllableRun();
        const { turns, phone, laptop } = setup(run);
        turns.submit(phone, { id: 'turn-pdone', text: 'a', private: true });
        await until(() => calls.length === 1);
        calls[0].resolve('private reply');
        turns.submit(phone, { id: 'turn-prun', text: 'b' });
        turns.submit(phone, { id: 'turn-pque', text: 'c' });
        turns.submit(laptop, { id: 'turn-lque', text: 'd' });
        await until(() => calls.length === 2);
        turns.fenceDevice(phone);
        expect(calls[1].signal.aborted).toBe(true);
        await until(() => calls.length === 3);
        expect(calls[2].text).toBe('d');
        expect(turns.view(laptop, 'turn-prun').state).toBe('cancelled');
        expect(turns.view(laptop, 'turn-pque').state).toBe('cancelled');
        expect(statusOf(capture(() => turns.view(phone, 'turn-pdone')))).toBe(410);
    });

    it('never replays work admitted before a restart', async () => {
        const { run, calls } = controllableRun();
        const first = setup(run);
        first.turns.submit(first.phone, { id: 'turn-before', text: 'x' });
        first.turns.submit(first.phone, { id: 'turn-queued', text: 'y' });
        first.turns.submit(first.phone, { id: 'turn-secret', text: 'z', private: true });
        await until(() => calls.length === 1);
        // Simulate a crash: a new sequencer opens the same database while the old one is gone.
        const secondRun = vi.fn<GatewayRun>(() => Promise.resolve('should not run'));
        const store = new GatewayStore(gatewayDatabasePath(first.home));
        const restarted = new GatewayTurns(store, secondRun);
        cleanups.unshift(async () => {
            await restarted.stop();
            store.close();
        });
        expect(restarted.view(first.phone, 'turn-before')).toEqual({
            id: 'turn-before',
            state: 'failed',
            text: INTERRUPTED_NOTICE
        });
        expect(restarted.view(first.phone, 'turn-queued').state).toBe('failed');
        expect(statusOf(capture(() => restarted.view(first.phone, 'turn-secret')))).toBe(410);
        expect(restarted.submit(first.phone, { id: 'turn-before', text: 'x' })).toMatchObject({
            created: false,
            view: { state: 'failed' }
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(secondRun).not.toHaveBeenCalled();
        calls[0].resolve('stale');
    });
});

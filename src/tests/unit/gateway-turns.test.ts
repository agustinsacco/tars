import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32 } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CoreStage } from '../../gateway/diagnostics.js';
import { TurnLog } from '../../harness/turn-log.js';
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
    MAX_TOOL_ACTIVITY,
    type Attachment,
    type GatewayRun,
    type LiveTurn,
    type VoiceHandoff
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
    voice?: VoiceHandoff;
    live?: LiveTurn;
}

/** A run whose calls stay pending until the test settles them or, unless stubborn, abort. */
function controllableRun(stubborn = false): { run: GatewayRun; calls: Deferred[] } {
    const calls: Deferred[] = [];
    const run: GatewayRun = (text, signal, isPrivate, _effect, voice, live) =>
        new Promise<string>((resolve, reject) => {
            calls.push({ resolve, reject, signal, text, isPrivate, voice, live });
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

describe('GatewayTurns alerts', () => {
    it('stores an alert as a reply without a request, with its origin', async () => {
        const log = new TurnLog();
        const { run } = controllableRun();
        const { turns, phone } = setup(run, { log });
        log.open({ id: 'alert_1234', origin: 'pulse', text: '' }).finish('done', '**The bill**');
        log.open({ id: 'discord_1', origin: 'discord', text: 'I paid it' }).finish('done', 'Good.');
        const history = turns.history(phone, 10);
        expect(history.map(({ id, role, text, origin }) => [id, role, text, origin])).toEqual([
            ['alert_1234.assistant', 'assistant', '**The bill**', 'pulse'],
            ['discord_1.user', 'user', 'I paid it', 'discord'],
            ['discord_1.assistant', 'assistant', 'Good.', undefined]
        ]);
        expect(turns.history(phone, 10, { query: 'bill' })).toHaveLength(1);
    });

    it('keeps references to saved memories and reads their words from the ledger', async () => {
        const log = new TurnLog();
        const { run } = controllableRun();
        let words = 'Dentist: Dr. Vega';
        const savedNote = vi.fn((id: string, revision: number) => ({
            id,
            revision,
            text: words,
            state: words ? ('saved' as const) : ('undone' as const)
        }));
        const { home, turns, phone } = setup(run, { log, savedNote });
        const turn = log.open({ id: 'discord_1', origin: 'discord', text: 'my dentist changed' });
        turn.finish('done', 'Noted.');
        // Facts are found after the reply.
        log.addSaved('discord_1', { id: 'mem_1', revision: 3, text: words, state: 'saved' });
        const saved = () => turns.history(phone, 10).map((message) => message.saved);
        expect(saved()).toEqual([
            undefined,
            [{ id: 'mem_1', revision: 3, text: words, state: 'saved' }]
        ]);
        expect(gatewayBytes(home)).not.toContain(words);
        words = '';
        expect(saved()[1]).toMatchObject([{ text: '', state: 'undone' }]);
        savedNote.mockImplementation(() => {
            throw new Error('Memory is not available');
        });
        expect(saved()).toEqual([undefined, undefined]);
        // A row that cannot be read loses its notes, not the conversation.
        savedNote.mockReset();
        const db = new DatabaseSync(gatewayDatabasePath(home));
        db.exec("UPDATE turn_saved SET memories='[{}]'");
        db.close();
        expect(saved()).toEqual([undefined, undefined]);
        expect(savedNote).not.toHaveBeenCalled();
    });
});

describe('GatewayTurns', () => {
    it('derives provenance only from processing steps, not activity, wording or voice mode', async () => {
        const cases: [CoreStage[], string | undefined][] = [
            [[], undefined],
            [['tool_end'], undefined],
            [['direct', 'recall', 'waiting'], undefined],
            [['direct'], 'local'],
            [['direct', 'live_capabilities'], 'local'],
            [['direct', 'tool_start', 'tool_end'], 'local'],
            [['direct', 'live_plan', 'live_clarify'], 'gemma'],
            [['direct', 'live_plan', 'live_answer', 'live_unverified'], 'gemma'],
            [['direct', 'live_blocked', 'live_escalate'], 'escalation'],
            [['direct', 'live_plan', 'live_invalid', 'live_escalate'], 'gemma_escalation'],
            [['direct', 'recall', 'waiting', 'acquired', 'first_text'], 'core']
        ];
        const { turns, phone } = setup(async (id, _signal, _private, _effect, _voice, live) => {
            live!.update({ activity: 'Thinking with Core' });
            for (const stage of cases[Number(id)][0]) live!.trace!(stage, 'sensitive tool');
            return 'Gemma';
        });
        for (const [i, [steps]] of cases.entries()) {
            const text = String(i);
            turns.submit(phone, {
                id: `turn-route-${i}`,
                text,
                ...(!steps.includes('recall') && {
                    voice: { transcript: text, instructions: '', live: true }
                })
            });
        }
        await until(() => turns.view(phone, `turn-route-${cases.length - 1}`).state === 'done');
        for (const [i, [, route]] of cases.entries()) {
            const { provenance } = turns.view(phone, `turn-route-${i}`);
            expect(provenance).toEqual(
                route ? { route, elapsedMs: expect.any(Number) } : undefined
            );
            if (provenance) expect(provenance.elapsedMs).toBeGreaterThanOrEqual(0);
        }
    });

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
        expect(turns.view(phone, id).provenance).toBeUndefined();
        calls[0].resolve('Complete.');
        await until(() => turns.view(phone, id).state === 'done');
        calls[0].live!.trace!('live_escalate');
        expect(turns.view(phone, id).metrics).toEqual(metrics);
        expect(turns.view(phone, id).provenance?.route).toBe('core');
        expect(turns.view(laptop, id).metrics).toBeUndefined();
        expect(turns.view(laptop, id).provenance).toBeUndefined();
        turns.fenceDevice(phone);
        expect(turns.view(phone, id).metrics).toBeUndefined();
        expect(turns.view(phone, id).provenance).toBeUndefined();
        expect(turns.history(phone, 2).at(-1)?.provenance).toBeUndefined();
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

    it('shows live text to every device and never persists progress or attachment bytes', async () => {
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
        expect(turns.view(laptop, id)).toEqual(turns.view(phone, id));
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
        calls[0].live!.trace!('acquired');
        calls[0].signal.addEventListener('abort', () => calls[0].resolve('late reply'));
        expect((await turns.cancel(phone, 'turn-run')).state).toBe('cancelled');
        expect(turns.view(phone, 'turn-run').provenance).toBeUndefined();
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

    it('shows tool cards to every device while running and stores settled cards with the turn', async () => {
        const { run, calls } = controllableRun();
        const { turns, store, phone, laptop, home } = setup(run);
        const id = 'turn-tools';
        turns.submit(phone, { id, text: 'What is on my calendar?' });
        await until(() => calls.length === 1);
        const live = calls[0].live!;
        const memory = live.tool!('memory');
        const calendar = live.tool!('calendar');
        live.tool!('read_secret_file')('done', 'Found results');
        memory('done', 'Found results');
        memory('failed', 'Unavailable');
        calendar('done', `raw provider error at ${home}`);
        live.tool!('mail');
        expect(turns.view(phone, id).tools).toEqual([
            {
                name: 'memory',
                label: 'Memory',
                state: 'done',
                elapsedMs: expect.any(Number),
                summary: 'Found results'
            },
            { name: 'calendar', label: 'Calendar', state: 'done', elapsedMs: expect.any(Number) },
            { name: 'mail', label: 'Mail headers', state: 'running', elapsedMs: expect.any(Number) }
        ]);
        expect(turns.view(laptop, id).tools).toHaveLength(3);
        calls[0].resolve('You have one event.');
        await until(() => turns.view(phone, id).state === 'done');
        const settled = [
            { name: 'memory', label: 'Memory', state: 'done', summary: 'Found results' },
            { name: 'calendar', label: 'Calendar', state: 'done' },
            { name: 'mail', label: 'Mail headers', state: 'cancelled' }
        ].map((tool) => ({ ...tool, elapsedMs: expect.any(Number) }));
        expect(turns.view(laptop, id).tools).toEqual(settled);
        expect(store.listHistory(5).map((message) => message.tools)).toEqual([undefined, settled]);
        const disk = gatewayBytes(home);
        for (const leaked of ['read_secret_file', 'raw provider error'])
            expect(disk).not.toContain(leaked);
    });

    it('bounds cards, ignores them after the turn ends and marks cards cut off by a cancel', async () => {
        const { run, calls } = controllableRun();
        const { turns, phone } = setup(run);
        turns.submit(phone, { id: 'turn-many', text: 'many' });
        await until(() => calls.length === 1);
        for (let i = 0; i < MAX_TOOL_ACTIVITY + 3; i++) calls[0].live!.tool!('skills')('done');
        calls[0].resolve('ok');
        await until(() => turns.view(phone, 'turn-many').state === 'done');
        calls[0].live!.tool!('memory')('done');
        expect(turns.view(phone, 'turn-many').tools).toHaveLength(MAX_TOOL_ACTIVITY);

        turns.submit(phone, { id: 'turn-cut', text: 'slow' });
        await until(() => calls.length === 2);
        const finish = calls[1].live!.tool!('workers');
        await turns.cancel(phone, 'turn-cut');
        finish('done', 'Found results');
        expect(turns.view(phone, 'turn-cut')).toMatchObject({
            state: 'cancelled',
            tools: [{ name: 'workers', state: 'cancelled' }]
        });
    });

    it('offers no provenance, tool cards or recent context to private and attachment turns', async () => {
        const { run, calls } = controllableRun();
        const { turns, store, phone } = setup(run);
        turns.submit(phone, { id: 'turn-hidden', text: 'secret', private: true });
        turns.submit(phone, { id: 'turn-file', text: 'file', attachments: [document] });
        await until(() => calls.length === 1);
        expect(calls[0].live!.tool).toBeUndefined();
        expect(calls[0].live!.recent).toBeUndefined();
        expect(calls[0].live!.trace).toBeUndefined();
        calls[0].resolve('private');
        await until(() => calls.length === 2);
        expect(calls[1].live!.tool).toBeUndefined();
        expect(calls[1].live!.recent).toBeUndefined();
        calls[1].live!.trace!('first_text');
        calls[1].resolve('file reply');
        await until(() => turns.view(phone, 'turn-file').state === 'done');
        expect(turns.view(phone, 'turn-hidden').provenance).toBeUndefined();
        expect(turns.view(phone, 'turn-file').provenance).toBeUndefined();
        expect(turns.history(phone, 5).every((message) => !message.provenance)).toBe(true);
        expect(store.updateTurn('turn-file', 'done', 'x')).toBe(false);
        expect(store.listHistory(5).every((message) => !message.tools)).toBe(true);
    });

    it('gives the running turn only earlier completed shared messages, bounded', async () => {
        const { run, calls } = controllableRun();
        const { turns, phone, laptop } = setup(run);
        const finish = async (index: number, id: string, reply: string, ok = true) => {
            await until(() => calls.length > index);
            if (ok) calls[index].resolve(reply);
            else calls[index].reject(new Error('provider failure'));
            await until(() => !['queued', 'running'].includes(turns.view(phone, id).state));
        };
        turns.submit(phone, { id: 'turn-rec1', text: 'one' });
        await finish(0, 'turn-rec1', 'reply one');
        turns.submit(phone, { id: 'turn-rec2', text: 'two' });
        await finish(1, 'turn-rec2', 'x'.repeat(5000));
        turns.submit(phone, { id: 'turn-rec3', text: 'with file', attachments: [document] });
        await finish(2, 'turn-rec3', 'file reply');
        turns.submit(phone, { id: 'turn-rec4', text: 'failed' });
        await finish(3, 'turn-rec4', '', false);
        turns.submit(phone, { id: 'turn-rec5', text: 'hidden', private: true });
        await finish(4, 'turn-rec5', 'private reply');
        turns.submit(laptop, { id: 'turn-rec6', text: 'three' });
        await until(() => calls.length === 6);
        turns.submit(phone, { id: 'turn-rec7', text: 'four' });
        turns.submit(phone, { id: 'turn-rec8', text: 'later' });
        calls[5].resolve('reply three');
        await until(() => calls.length === 7);
        const recent = calls[6].live!.recent!();
        expect(recent.map(({ role, text }) => [role, text.slice(0, 11)])).toEqual([
            ['user', 'one'],
            ['assistant', 'reply one'],
            ['user', 'two'],
            ['assistant', 'xxxxxxxxxxx'],
            ['user', 'three'],
            ['assistant', 'reply three']
        ]);
        expect(recent[3].text).toHaveLength(1000);
        calls[6].resolve('reply four');
        await until(() => calls.length === 8);
        expect(calls[7].live!.recent!().map(({ text }) => text.slice(0, 11))).toEqual([
            'two',
            'xxxxxxxxxxx',
            'three',
            'reply three',
            'four',
            'reply four'
        ]);
        calls[7].resolve('done');
        await until(() => turns.view(phone, 'turn-rec8').state === 'done');
        expect(calls[7].live!.recent!()).toEqual([]);
    });

    it('inherits only a completed Live calendar receipt, never a typed reminders-only card', async () => {
        const { run, calls } = controllableRun();
        const { turns, phone } = setup(run);
        for (const [i, id] of ['typed-card', 'spoken-card', 'next-card'].entries()) {
            turns.submit(phone, {
                id,
                text: 'hello',
                ...(i && { voice: { transcript: 'hello', instructions: '', live: true } })
            });
            await until(() => calls.length === i + 1);
            if (i > 0)
                expect(!!calls[i].live!.recent!(false, true).at(-1)?.calendarRead).toBe(i === 2);
            calls[i].live!.tool!('calendar')('done', 'Reminders only');
            calls[i].resolve('Synthetic reply');
            await until(() => turns.view(phone, id).state === 'done');
        }
    });
    it('distinguishes prior inbox data from an adjacent single Live read on the same device', async () => {
        const { run, calls } = controllableRun();
        const { turns, phone, laptop } = setup(run);
        for (const [i, device] of [phone, phone, phone, laptop, laptop, laptop].entries()) {
            const id = 'mail-context-' + i;
            const text = 'Check my recent emails';
            turns.submit(device, {
                id,
                text,
                ...(i && { voice: { transcript: text, instructions: '', live: true } })
            });
            await until(() => calls.length === i + 1);
            if (i)
                expect(calls[i].live!.recent!(false, true).at(-1)?.mailRead).toBe(
                    i === 2 ? 'current' : 'prior'
                );
            calls[i].live!.tool!('mail')(
                i === 4 ? 'failed' : 'done',
                i === 4 ? 'Unavailable' : 'Found results'
            );
            if (i === 3) calls[i].live!.tool!('calendar')('done', 'Found results');
            calls[i].resolve('Synthetic result');
            await until(() => turns.view(device, id).state === 'done');
        }
    });
    it('stores the mail card the way 1.66 reads it, so a rollback still withholds subjects', async () => {
        const { run, calls } = controllableRun();
        const { home, turns, phone } = setup(run);
        for (const [index, name] of ['mail', 'read_inbox_headers'].entries()) {
            const id = `mail-rollback-${index}`;
            turns.submit(phone, { id, text: 'Check my inbox' });
            await until(() => calls.length === index + 1);
            const { live } = calls[index];
            if (name === 'mail') live!.tool!('mail')('done', 'Found results');
            else live!.step!({ id: 'c1', name, label: 'Mail headers', state: 'done' });
            calls[index].resolve('Synthetic reply');
            await until(() => turns.view(phone, id).state === 'done');
            const db = new DatabaseSync(gatewayDatabasePath(home), { readOnly: true });
            const row = db.prepare('SELECT tools FROM turn_tools WHERE turn_id=?').get(id);
            db.close();
            const [card] = JSON.parse(String(row?.tools));
            expect(card.name).toBe('mail');
            expect(Object.keys(card).sort()).toEqual(
                name === 'mail'
                    ? ['elapsedMs', 'name', 'state', 'summary']
                    : ['elapsedMs', 'name', 'state']
            );
            expect(turns.view(phone, id).tools?.[0].label).toBe('Mail headers');
        }
    });
    it('keeps the mail card readable by 1.66 when other tools ran in the same turn', async () => {
        const { run, calls } = controllableRun();
        const { home, turns, phone } = setup(run);
        const names = ['read_mail_headers', 'bash', ...Array(20).fill('qt_get_positions')];
        turns.submit(phone, { id: 'mixed-tools', text: 'Check my inbox, then the disk' });
        await until(() => calls.length === 1);
        for (const [index, name] of names.entries())
            calls[0].live!.step!({
                id: `c${index}`,
                name,
                label: 'Tool',
                state: 'done',
                summary: 'Found results',
                detail: 'df -h'
            });
        calls[0].resolve('Synthetic reply');
        await until(() => turns.view(phone, 'mixed-tools').state === 'done');
        const db = new DatabaseSync(gatewayDatabasePath(home), { readOnly: true });
        const row = db.prepare("SELECT tools FROM turn_tools WHERE turn_id='mixed-tools'").get();
        db.close();
        // 1.66 accepts only these keys, and at most 12 cards.
        expect(JSON.parse(String(row?.tools))).toEqual([
            { name: 'mail', state: 'done', elapsedMs: expect.any(Number) }
        ]);
        expect(turns.view(phone, 'mixed-tools').tools).toHaveLength(names.length);
    });
    it('admits live voice only for shared plain transcripts and keeps legacy digests', async () => {
        const { run, calls } = controllableRun();
        const { turns, store, phone } = setup(run);
        const voice = (live?: boolean, instructions = '') => ({
            transcript: 'hello',
            instructions,
            ...(live !== undefined && { live })
        });
        const submit = (input: Partial<Parameters<typeof turns.submit>[1]>) =>
            statusOf(
                capture(() => turns.submit(phone, { id: 'turn-voice', text: 'hello', ...input }))
            );
        expect(submit({ voice: { ...voice(), overlap: true } })).toBe(400);
        expect(submit({ voice: voice(true), private: true })).toBe(400);
        expect(submit({ voice: voice(true, 'Be brief') })).toBe(400);
        expect(submit({ voice: voice(true), attachments: [document] })).toBe(400);
        turns.submit(phone, { id: 'turn-legacy', text: 'hello', voice: voice() });
        turns.submit(phone, { id: 'turn-false', text: 'hello', voice: voice(false) });
        turns.submit(phone, { id: 'turn-voice', text: 'hello', voice: voice(true) });
        const legacy = (_id: string) =>
            hmacHex(store.macKey(), JSON.stringify([phone, false, 'hello', '']));
        expect(store.findTurn('turn-legacy')!.requestMac).toBe(legacy('turn-legacy'));
        expect(store.findTurn('turn-false')!.requestMac).toBe(legacy('turn-false'));
        expect(store.findTurn('turn-voice')!.requestMac).not.toBe(legacy('turn-voice'));
        expect(submit({ voice: voice() })).toBe(409);
        expect(
            turns.submit(phone, { id: 'turn-voice', text: 'hello', voice: voice(true) })
        ).toMatchObject({
            created: false
        });
        expect(submit({ voice: voice(false) })).toBe(409);
        expect(submit({ voice: { ...voice(true), overlap: true } })).toBe(409);
        expect(
            statusOf(
                capture(() =>
                    turns.submit(phone, { id: 'turn-legacy', text: 'hello', voice: voice(true) })
                )
            )
        ).toBe(409);
        // Live speech does not wait for the turn before it. The older kinds still do.
        await until(() => calls.length === 2);
        expect(calls[0].voice).toEqual({ transcript: 'hello', instructions: '' });
        expect(calls[1].voice).toEqual({ transcript: 'hello', instructions: '', live: true });
        calls[0].resolve('one');
        await until(() => calls.length === 3);
        expect(calls[2].voice).toEqual({ transcript: 'hello', instructions: '' });
        for (const call of calls) call.resolve('done');
    });
    it('lets the owner keep talking while an earlier voice turn works, up to a limit', async () => {
        const { run, calls } = controllableRun();
        const { turns, phone } = setup(run);
        const say = (id: string) =>
            turns.submit(phone, {
                id,
                text: id,
                voice: { transcript: id, instructions: '', live: true }
            });
        for (let i = 0; i < 5; i++) say('voice-turn-' + i);
        await until(() => calls.length === 3);
        expect(calls.map((call) => call.text)).toEqual([0, 1, 2].map((i) => 'voice-turn-' + i));
        // A later answer does not wait for the first one.
        calls[1].resolve('Quick answer.');
        await until(() => turns.view(phone, 'voice-turn-1').state === 'done');
        expect(turns.view(phone, 'voice-turn-0').state).toBe('running');
        await until(() => calls.length === 4);
        expect(calls[3].text).toBe('voice-turn-3');
        await turns.stop();
        expect(calls.every((call, i) => i === 1 || call.signal.aborted)).toBe(true);
    });
    it('gives the speaking device what to say, sentence by sentence, and no other device', async () => {
        const { run, calls } = controllableRun();
        const { turns, phone, laptop } = setup(run);
        const id = 'voice-speech';
        turns.submit(phone, {
            id,
            text: 'Check my email',
            voice: { transcript: 'Check my email', instructions: '', live: true }
        });
        await until(() => calls.length === 1);
        const { live } = calls[0];
        live!.say!('Let me check your email.');
        live!.update({ delta: 'You have two new messages. The first is from' });
        expect(turns.view(phone, id).speech).toEqual([
            { text: 'Let me check your email.', progress: true },
            { text: 'You have two new messages.' }
        ]);
        expect(turns.view(laptop, id)).not.toHaveProperty('speech');
        calls[0].resolve('You have two new messages. The first is from Lee.');
        await until(() => turns.view(phone, id).state === 'done');
        expect(turns.view(phone, id).speech?.map(({ text }) => text)).toEqual([
            'Let me check your email.',
            'You have two new messages.',
            'The first is from Lee.'
        ]);
        turns.fenceDevice(phone);
        expect(turns.view(phone, id)).not.toHaveProperty('speech');
    });
});

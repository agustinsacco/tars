import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayStore, gatewayDatabasePath } from '../../gateway/gateway-store.js';
import {
    FAILED_NOTICE,
    GatewayTurns,
    INTERRUPTED_NOTICE,
    TIMEOUT_NOTICE
} from '../../gateway/gateway-turns.js';
import { GatewayError, type GatewayRun } from '../../gateway/gateway-types.js';

const homes: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

interface Deferred {
    resolve: (value: string) => void;
    reject: (error: unknown) => void;
    signal: AbortSignal;
    text: string;
    isPrivate: boolean;
}

/** A run whose calls stay pending until the test settles them or, unless stubborn, abort. */
function controllableRun(stubborn = false): { run: GatewayRun; calls: Deferred[] } {
    const calls: Deferred[] = [];
    const run: GatewayRun = (text, signal, isPrivate) =>
        new Promise<string>((resolve, reject) => {
            calls.push({ resolve, reject, signal, text, isPrivate });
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
            const cancelling = turns.cancel(phone, 'turn-stubborn');
            await vi.advanceTimersByTimeAsync(2000);
            expect((await cancelling).state).toBe('running');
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
        const onDisk = fs
            .readdirSync(path.dirname(gatewayDatabasePath(home)))
            .map((file) =>
                fs.readFileSync(path.join(path.dirname(gatewayDatabasePath(home)), file))
            )
            .map((bytes) => bytes.toString('latin1'))
            .join('');
        expect(onDisk).not.toContain('my secret');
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

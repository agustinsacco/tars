import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeEngine } from '../live-fixture.js';
import { RealtimeSessions } from '../../realtime/session.js';
import { probeEngine } from '../../realtime/engine.js';
import { saveLiveSettings } from '../../companion/preferences.js';

let home: string, engine: FakeEngine, sessions: RealtimeSessions;
const trace = vi.fn();
const ctx = { deviceId: 'phone', signal: new AbortController().signal };
const post = (op: string, body: unknown, context = ctx) =>
    sessions.handle('POST', `/v2/realtime/${op}`, body, context);
const start = async () => (await post('start', { stream: 2, consent: true })) as { id: string };
async function connect() {
    const { id } = await start();
    const hello = { id, ...((await post('ticket', { id })) as { ticket: string }) };
    return sessions.openStream(hello)!;
}
const pcm = Buffer.alloc(6400, 9).toString('base64');
beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'live-'));
    engine = new FakeEngine();
    await engine.start(home);
    trace.mockClear();
    sessions = new RealtimeSessions(home, () => trace);
});
afterEach(async () => {
    vi.useRealTimers();
    sessions.stop();
    await engine.stop();
    rmSync(home, { recursive: true, force: true });
});
describe('Live ASR lane', () => {
    it('checks method, membership, consent, protocol and host-only settings', async () => {
        await expect(post('start', { consent: true })).rejects.toMatchObject({ status: 400 });
        await expect(post('start', { consent: false, stream: 2 })).rejects.toMatchObject({
            status: 400
        });
        await expect(post('status', {})).rejects.toMatchObject({ status: 405 });
        await expect(post('start', {}, { ...ctx, deviceId: '' })).rejects.toMatchObject({
            status: 401
        });
        await expect(post('setup', { action: 'install', backend: 'cpu' })).rejects.toMatchObject({
            status: 400
        });
        await expect(
            post('setup', { action: 'install', backend: 'cpu', consent: true, url: 'x' })
        ).rejects.toMatchObject({ status: 400 });
        await expect(
            post('setup', { action: 'configure', language: 'auto', pauseMs: 0 })
        ).rejects.toMatchObject({ status: 400 });
        saveLiveSettings(home, { language: 'es', pauseMs: 990 });
        await start();
        expect(engine.requests.at(-1)).toEqual({ op: 'start', language: 'es', pauseMs: 990 });
        await expect(post('setup', { action: 'stop' })).rejects.toMatchObject({ status: 409 });
        await expect(
            post('start', { consent: true, stream: 2 }, { ...ctx, deviceId: 'other' })
        ).rejects.toMatchObject({ status: 409 });
    });
    it('preserves PCM order, sends only silence while muted and never returns echo as a command', async () => {
        engine.response = (seq) => ({ speaking: true, ms: 30, final: seq < 1 ? 'echo' : 'hello' });
        const stream = await connect();
        expect(await stream.frame({ seq: 0, pcm, muted: true }, ctx.signal)).toEqual({
            seq: 0,
            pcm: '',
            ms: 30,
            speaking: false
        });
        expect(engine.frames[0].pcm).toBe(Buffer.alloc(6400).toString('base64'));
        expect(await stream.frame({ seq: 1, pcm, muted: false }, ctx.signal)).toMatchObject({
            final: 'hello',
            seq: 1
        });
        expect(engine.frames[1].pcm).toBe(pcm);
        stream.stop();
        expect(stream.signal.aborted).toBe(true);
        expect(JSON.stringify(trace.mock.calls)).not.toMatch(/hello|echo|CQkJ/);
    });
    it('fences failed, oversized or unexpected model messages', async () => {
        for (const data of [
            { speaking: false, ms: -1 },
            { speaking: true, ms: 1, final: 'x'.repeat(33000) },
            { error: 'offline' },
            { speaking: true, ms: 1, tool: 'mail' }
        ]) {
            engine.response = () => data;
            const stream = await connect();
            await expect(
                stream.frame({ seq: 0, pcm, muted: false }, ctx.signal)
            ).rejects.toBeDefined();
            expect(stream.signal.aborted).toBe(true);
        }
    });
    it('rejects public or replaced sockets', async () => {
        chmodSync(join(home, 'data/gateway/live/agent.sock'), 0o666);
        expect(await probeEngine(home, ctx.signal)).toEqual({ ready: false });
        await expect(start()).rejects.toMatchObject({ status: 503 });
    });
    it('ends idle sessions and rejects expired tickets', async () => {
        const { id } = await start();
        vi.useFakeTimers();
        const ticket = (await post('ticket', { id })) as { ticket: string };
        vi.advanceTimersByTime(10001);
        expect(sessions.openStream({ id, ...ticket })).toBeUndefined();
        vi.useRealTimers();
        await expect(post('ticket', { id: randomUUID() })).rejects.toMatchObject({ status: 404 });
    });
    it('stops the lane on aborted frame, revocation and replacement', async () => {
        const a = await connect();
        const b = await connect();
        expect(a.signal.aborted).toBe(true);
        const c = new AbortController();
        engine.silent = true;
        const pending = b.frame({ seq: 0, pcm, muted: false }, c.signal);
        c.abort();
        await expect(pending).rejects.toBeDefined();
        expect(b.signal.aborted).toBe(true);
        const d = await connect();
        sessions.stop('other');
        expect(d.signal.aborted).toBe(false);
        sessions.stop(ctx.deviceId);
        expect(d.signal.aborted).toBe(true);
    });
});

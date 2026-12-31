import { readFileSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import type { NativeDuplex } from '../src/duplex';
import { NativeSpeaker } from '../src/nativeSpeaker';

// Use the shipped application and document-start transport, not a hand-written
// __tarsDuplex shim. Substitute only the pinned native endpoint and microphone.
async function openAndroid(page: Page, short = false) {
    await page.addInitScript({
        content:
            `window.ReactNativeWebView = {postMessage: raw => window.nativePost(raw)};\n` +
            readFileSync('../mobile/modules/tars-companion/assets/transport.js', 'utf8')
    });
    await page.addInitScript((short) => {
        let socket = 0,
            capture = 0,
            timer = 0,
            turn = '';
        const session = crypto.randomUUID();
        const respond = (reply: object) =>
            (window.ReactNativeWebView as any).onmessage({ data: JSON.stringify(reply) });
        const emit = (duplex: string, text?: string) => respond({ duplex, text, socket, capture });
        const stats = {
            sent: 0,
            muted: 0,
            played: 0,
            flushes: 0,
            drainToken: 0,
            diagnostics: [] as { event: string; turnId?: string }[],
            peak: 0,
            words: undefined as string | undefined,
            queued: 0,
            stop: 0,
            closed: 0,
            release: 0,
            starts: 0,
            errors: [] as string[],
            speech: [] as string[],
            turns: [] as unknown[]
        };
        const sample = btoa('\x04\x01'.repeat(480));
        const commands = {
            startAudio() {
                emit('audioReady', 'aec');
                timer = window.setInterval(() => emit('pcm', sample), 20);
            },
            open() {
                emit('open');
            },
            send(text: string) {
                const req = JSON.parse(text);
                if (req.ticket === 'one-time' && req.id === session) {
                    emit('message', JSON.stringify({ ready: true }));
                    return;
                }
                if (
                    req.seq !== stats.sent++ ||
                    atob(req.pcm).length !== 6400 ||
                    typeof req.muted !== 'boolean'
                )
                    stats.errors.push('wrong request');
                if (req.muted) {
                    stats.muted++;
                    if (atob(req.pcm) !== '\0'.repeat(6400)) stats.errors.push('non-silent echo');
                }
                stats.peak = Math.max(stats.peak, ++stats.queued);
                setTimeout(() => {
                    stats.queued--;
                    emit(
                        'message',
                        JSON.stringify({
                            seq: req.seq,
                            pcm: '',
                            ms: 63,
                            speaking: req.seq === 0 || (!req.muted && !!stats.words),
                            partial: req.seq === 0 ? 'Check' : req.muted ? undefined : stats.words,
                            final: req.seq === 2 ? 'Check calendar' : req.muted ? 'Echo' : undefined
                        })
                    );
                }, 385);
            },
            play(pcm: string) {
                const bytes = atob(pcm);
                if (!bytes.length || bytes.length % 2 || bytes.length > 6400)
                    stats.errors.push('invalid playback');
                stats.played++;
            },
            flush() {
                stats.flushes++;
            },
            stopAudio() {
                stats.stop++;
                clearInterval(timer);
            },
            close() {
                stats.closed++;
            }
        };
        function fetchReply(path: string, body: any) {
            switch (path) {
                case '/v2/hello':
                    return { version: 2, host: 'Android test', fingerprint: 'mobile' };
                case '/v2/settings':
                    return { name: 'Tars', zone: 'UTC' };
                case '/v2/calendar':
                    return { tasks: [], events: [] };
                case '/v2/history':
                    return { messages: [] };
                case '/v2/inbox':
                    return { items: [] };
                case '/v2/realtime/status':
                    return { available: true, stream: 2, language: 'auto', pauseMs: 820 };
                case '/v2/realtime/start':
                    stats.starts++;
                    if (!body.consent || body.stream !== 2) stats.errors.push('missing consent');
                    return { id: session };
                case '/v2/realtime/ticket':
                    return { ticket: 'one-time' };
                case '/v2/realtime/stop':
                    stats.release++;
                    return {};
                case '/v2/diagnostics':
                    stats.diagnostics.push(body);
                    return {};
                case '/v2/turns':
                    stats.turns.push(body);
                    turn = body.id;
                    return { id: turn, state: 'queued' };
                case `/v2/turns/${turn}`:
                    return { id: turn, state: 'done', text: 'No meetings.' };
                case '/v2/studio/stream':
                    stats.speech.push(body.text);
                    return {
                        id: 'answer',
                        pcm: btoa('\x01\x01'.repeat(short ? 3200 : 240000)),
                        done: true
                    };
                case '/v2/events':
                    return {};
                default:
                    stats.errors.push('unexpected fetch');
                    return {};
            }
        }
        function nativePost(raw: string) {
            const m = JSON.parse(raw);
            if (m.type === 'fetch') {
                const result = fetchReply(m.path, m.body ? JSON.parse(atob(m.body)) : null);
                respond({
                    id: m.id,
                    status: 200,
                    body: btoa(JSON.stringify(result)),
                    contentType: 'application/json'
                });
            } else if (m.type === 'duplex') {
                if (m.op === 'startAudio') capture = m.capture;
                if (m.op === 'open') socket = m.socket;
                if (m.op === 'drain') stats.drainToken = m.token;
                else if (m.op in commands)
                    (commands as any)[m.op](m.op === 'play' ? m.pcm : m.text);
                else stats.errors.push('unexpected duplex command');
            }
        }
        const finish = (duplex: string) => respond({ duplex, capture, token: stats.drainToken });
        Object.assign(window, { stats, nativePost, emit, finish });
    }, short);
    await page.goto('/');
    const snapshot = () => page.evaluate(() => (window as any).stats);
    await page.getByRole('button', { name: 'Start voice conversation' }).click();
    await expect(page.getByText('No meetings.')).toBeVisible();
    return snapshot;
}

test('Android transport clocks 385 ms round trips, reads matched replies and fences late native events', async ({
    page
}) => {
    const snapshot = await openAndroid(page);
    await expect.poll(async () => (await snapshot()).muted).toBeGreaterThan(2);
    const running = await snapshot();
    expect(running.peak).toBeGreaterThanOrEqual(3);
    expect(running.peak).toBeLessThanOrEqual(6);
    expect(running.played).toBeGreaterThan(0);
    expect(running.speech).toEqual(['No meetings.']);
    expect(running.turns).toEqual([
        {
            id: expect.any(String),
            text: 'Check calendar',
            voice: { live: true, instructions: '', transcript: 'Check calendar' }
        }
    ]);
    const loud = () =>
        page.evaluate(() => {
            const w = window as any;
            for (let n = 0; n < 6; n++) w.emit('pcm', btoa('\x01\x60'.repeat(480)));
        });
    const events = async () => (await snapshot()).diagnostics.map((d: any) => d.event);
    await loud();
    await expect.poll(events).toContain('noise_ignored');
    expect((await snapshot()).flushes).toBe(0);
    await expect(page.getByRole('heading', { name: 'Speaking' })).toBeVisible();
    await page.evaluate(() => ((window as any).stats.words = 'Hold on'));
    await loud();
    await expect.poll(async () => (await snapshot()).flushes).toBe(1);
    await expect(page.getByRole('heading', { name: 'Hearing you' })).toBeVisible();
    await page.evaluate(() => {
        const w = window as any;
        window.dispatchEvent(new Event('tars:interrupt'));
        w.emit('audioError');
        w.emit('audioReady');
        w.emit('pcm', 'invalid');
        w.emit('close');
        window.dispatchEvent(new Event('tars:resume'));
    });
    await expect.poll(async () => (await snapshot()).queued).toBe(0);
    await expect(page.getByText('Mic off · Stopped')).toBeVisible();
    expect(await snapshot()).toMatchObject({
        closed: 1,
        stop: 1,
        release: 1,
        starts: 1,
        errors: [],
        turns: running.turns
    });
});

for (const outcome of ['drained', 'drainFailed']) {
    test(`Android keeps capture suppressed until native ${outcome}, without replay`, async ({
        page
    }) => {
        const snapshot = await openAndroid(page, true);
        await expect.poll(async () => (await snapshot()).drainToken).toBe(1);
        const before = await snapshot();
        await expect
            .poll(async () => (await snapshot()).muted, { intervals: [50] })
            .toBeGreaterThan(before.muted + 1);
        await expect(page.getByRole('heading', { name: 'Speaking' })).toBeVisible();
        const events = async () =>
            (await snapshot()).diagnostics
                .filter((d: any) => d.turnId === before.turns[0].id)
                .map((d: any) => d.event);
        expect(await events()).toContain('playback_native');
        expect(await events()).not.toContain('playback_end');
        await page.evaluate((event) => (window as any).finish(event), outcome);
        await expect.poll(events).toContain('playback_end');
        const complete = outcome === 'drained';
        expect(await events()).toContain(complete ? 'playback_drained' : 'playback_failed');
        expect(await events()).not.toContain(complete ? 'playback_failed' : 'playback_drained');
        expect(await snapshot()).toMatchObject({
            flushes: complete ? 0 : 1,
            played: before.played,
            speech: ['No meetings.'],
            errors: []
        });
        expect(JSON.stringify((await snapshot()).diagnostics)).not.toMatch(
            /meetings|calendar|pcm|transcript/
        );
        await page.getByRole('button', { name: 'Stop audio' }).click();
    });
}

test('older APKs without drain use an estimate and still flush on interruption', async () => {
    const control = new AbortController();
    let flushes = 0;
    const packets: string[] = [];
    const bridge = {
        play: (pcm: string) => packets.push(pcm),
        flush: () => flushes++
    } as unknown as NativeDuplex;
    const speaker = new NativeSpeaker(bridge, control.signal, () => {});
    const buffer = {
        sampleRate: 24000,
        getChannelData: () => new Float32Array(480)
    } as AudioBuffer;
    await speaker.push(buffer);
    expect(await speaker.drain()).toBe(false);
    await speaker.push(buffer);
    control.abort();
    await expect(speaker.drain()).rejects.toMatchObject({ name: 'AbortError' });
    await expect(speaker.push(buffer)).rejects.toMatchObject({ name: 'AbortError' });
    speaker.close(true);
    expect(flushes).toBe(1);
    expect(packets).toHaveLength(2);
});

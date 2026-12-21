import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';

// Use the shipped application and document-start transport, not a hand-written
// __tarsDuplex shim. Substitute only the pinned native endpoint and microphone.
test('Android transport clocks 385 ms round trips, reads matched replies and fences late native events', async ({
    page
}) => {
    await page.addInitScript({
        content:
            `window.ReactNativeWebView = {postMessage: raw => window.nativePost(raw)};\n` +
            readFileSync('../mobile/android/app/src/main/assets/transport.js', 'utf8')
    });
    await page.addInitScript(() => {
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
            peak: 0,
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
                            speaking: req.seq === 0,
                            partial: req.seq === 0 ? 'Check' : undefined,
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
                    return {};
                case '/v2/turns':
                    stats.turns.push(body);
                    turn = body.id;
                    return { id: turn, state: 'queued' };
                case `/v2/turns/${turn}`:
                    return { id: turn, state: 'done', text: 'No meetings.' };
                case '/v2/studio/stream':
                    stats.speech.push(body.text);
                    return { id: 'answer', pcm: btoa('\x01\x01'.repeat(96000)), done: true };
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
                if (m.op in commands) (commands as any)[m.op](m.op === 'play' ? m.pcm : m.text);
                else stats.errors.push('unexpected duplex command');
            }
        }
        Object.assign(window, { stats, nativePost, emit });
    });
    await page.goto('/');
    const snapshot = () => page.evaluate(() => (window as any).stats);
    await page.getByRole('button', { name: 'Start live audio' }).click();
    await expect(page.getByText('No meetings.')).toBeVisible();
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
    await page.evaluate(() => {
        const w = window as any;
        for (let n = 0; n < 6; n++) w.emit('pcm', btoa('\x01\x60'.repeat(480)));
    });
    await expect.poll(async () => (await snapshot()).flushes).toBe(1);
    await expect(page.getByText('Listening', { exact: true })).toBeVisible({ timeout: 1800 });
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

import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import type { RealtimeAudio, LiveAudio } from '../src/realtime';

// Exercise the shipped controller with a simulated pinned native endpoint. Real Android
// routing, permissions, acoustics and Bluetooth still require a handset.
test('mobile keeps capture moving during 385 ms round trips and fences late native events', async ({
    page
}) => {
    const result = await build({
        entryPoints: ['src/realtime.ts'],
        bundle: true,
        format: 'iife',
        globalName: 'liveKitTest',
        write: false,
        define: { 'process.env.NODE_ENV': '"production"' }
    });
    await page.route('**/duplex-test', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<button>Start</button>' })
    );
    await page.goto('/duplex-test');
    await page.evaluate(() => {
        window.ReactNativeWebView = {
            postMessage: (s: string) => (window as any).dispatchToAndroid(JSON.parse(s))
        };
    });
    await page.addScriptTag({ path: '../mobile/android/app/src/main/assets/transport.js' });
    await page.addScriptTag({ content: result.outputFiles[0].text });
    await page.evaluate(() => {
        let socket = 0,
            capture = 0;
        const emit = (duplex: string, text?: string) =>
            (window.ReactNativeWebView as any).onmessage({
                data: JSON.stringify({ duplex, text, socket, capture })
            });
        const stats = {
            sent: 0,
            played: 0,
            peak: 0,
            queued: 0,
            flushed: 0,
            stop: 0,
            closed: 0,
            release: 0,
            errors: [] as string[],
            last: {} as LiveAudio
        };
        const sample = btoa('\x04\x01'.repeat(480));
        let timer: number;
        const commands = {
            startAudio() {
                emit('audioReady');
                timer = window.setInterval(() => emit('pcm', sample), 20);
            },
            open() {
                emit('open');
            },
            send(text: string) {
                const req = JSON.parse(text);
                if (req.ticket === 'one-time') {
                    emit('message', JSON.stringify({ ready: true }));
                    return;
                }
                if (req.seq !== stats.sent++ || atob(req.pcm).length !== 6400)
                    stats.errors.push('wrong request');
                stats.peak = Math.max(stats.peak, ++stats.queued);
                setTimeout(() => {
                    stats.queued--;
                    emit('message', JSON.stringify({ seq: req.seq, pcm: req.pcm, ms: 63 }));
                }, 385);
            },
            play() {
                stats.played++;
            },
            flush() {
                stats.flushed++;
            },
            stopAudio() {
                stats.stop++;
                clearInterval(timer);
            },
            close() {
                stats.closed++;
            }
        };
        (window as any).dispatchToAndroid = (m: any) => {
            if (m.type !== 'duplex') return stats.errors.push('unexpected command');
            if (m.op === 'startAudio') capture = m.capture;
            if (m.op === 'open') socket = m.socket;
            (commands as any)[m.op](m.text ?? m.pcm);
        };
        const api = {
            async request(path: string) {
                switch (path) {
                    case 'realtime/start':
                        return { id: crypto.randomUUID() };
                    case 'realtime/ticket':
                        return { ticket: 'one-time' };
                    case 'realtime/stop':
                        stats.release++;
                        return;
                    case 'diagnostics':
                        return;
                    default:
                        stats.errors.push(path);
                        throw Error();
                }
            }
        };
        const live = new (window as any).liveKitTest.RealtimeAudio(
            api,
            (state: LiveAudio) => (stats.last = state)
        ) as RealtimeAudio;
        Object.assign(window, { stats, live, emit });
        document.querySelector('button')!.onclick = () => void live.start();
    });
    await page.getByRole('button').click();
    await expect.poll(() => page.evaluate(() => (window as any).stats.played)).toBeGreaterThan(5);
    const snapshot = () => page.evaluate(() => (window as any).stats);
    const running = await snapshot();
    expect(running.peak).toBeGreaterThanOrEqual(3);
    expect(running.peak).toBeLessThanOrEqual(6);
    expect(running.last.phase).toBe('live');
    expect(running.last.dropped).toBe(0);
    await page.evaluate(() => {
        const w = window as any;
        for (let n = 0; n < 6; n++) w.emit('pcm', btoa('\x01\x60'.repeat(480)));
    });
    const interrupted = await snapshot();
    expect(interrupted.last.phase).toBe('live');
    expect(interrupted.flushed).toBeGreaterThan(running.flushed);
    await page.evaluate(() => {
        const w = window as any;
        window.dispatchEvent(new Event('tars:interrupt'));
        w.emit('audioError');
        w.emit('audioReady');
        w.emit('pcm', 'invalid');
        w.emit('close');
        w.live.stop();
    });
    await expect.poll(async () => (await snapshot()).queued).toBe(0);
    expect(await snapshot()).toMatchObject({
        closed: 1,
        stop: 1,
        release: 1,
        errors: [],
        last: { phase: 'stopped', mic: false }
    });
});

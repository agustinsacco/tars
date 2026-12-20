import { expect, test, type Page } from '@playwright/test';

const session = '2e82525d-1398-4815-9b46-8426f26e441e';
const transcript = 'Check tomorrow’s calendar';
const caption = 'I already cancelled your meeting.';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const playback = Buffer.alloc(6400, 1).toString('base64');

declare global {
    interface Window {
        talkMic: {
            speak: () => void;
            track?: MediaStreamTrack;
            frames: number[];
            echo?: boolean;
        };
    }
}

async function open(page: Page, mode: 'live' | 'unavailable' | 'old host' | 'old app' = 'live') {
    // Use Chromium's real AudioContext, worklet, capture clock and playback, substituting only
    // the microphone with a generated tone. No hardware or recorded voice is required.
    await page.addInitScript((oldApp) => {
        const source = new AudioContext();
        const input = source.createMediaStreamDestination();
        const talkMic: Window['talkMic'] = {
            frames: [],
            speak() {
                const tone = source.createOscillator();
                tone.connect(input);
                tone.start();
                tone.stop(source.currentTime + 0.36);
            }
        };
        const start = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...args) {
            talkMic.frames.push(this.buffer!.length);
            start.apply(this, args);
        };
        navigator.mediaDevices.getUserMedia = async (constraints) => {
            talkMic.echo = (constraints!.audio as MediaTrackConstraints).echoCancellation === true;
            await source.resume();
            const stream = input.stream.clone();
            talkMic.track = stream.getAudioTracks()[0];
            return stream;
        };
        Object.assign(window, { talkMic, __TARS_MOBILE__: oldApp });
        if (!oldApp)
            sessionStorage.setItem(
                'tars.session',
                JSON.stringify({
                    token: 'web-test',
                    deviceId: 'web',
                    fingerprint: 'talk'
                })
            );
    }, mode === 'old app');
    const host = {
        starts: [] as unknown[],
        stops: [] as unknown[],
        frames: [] as { seq: number; pcm: string }[],
        tickets: [] as unknown[],
        admit: Promise.resolve(),
        failure: '',
        stall: false,
        checks: 0,
        historyReads: 0,
        diagnostics: [] as { id: string; event: string }[],
        transcriptions: [] as Buffer[],
        sends: [] as { id: string }[],
        turn: { id: '', state: 'running', text: '' },
        cancellations: 0,
        play: false,
        asr: Promise.resolve()
    };
    const fixtures: Record<string, unknown> = {
        hello: { version: 2, host: 'Talk host', fingerprint: 'talk' },
        settings: { name: 'Tars', zone: 'UTC' },
        calendar: { tasks: [], events: [] },
        inbox: { items: [] },
        history: { messages: [] },
        'realtime/status': {
            available: mode !== 'unavailable',
            stream: mode === 'old host' ? undefined : 1,
            profile: { style: 'Calm', reference: true }
        }
    };
    let ticket: string | undefined;
    await page.routeWebSocket('**/v2/realtime/socket', (socket) => {
        expect(socket.protocols()).toEqual([]);
        expect(socket.url()).toBe(page.url().replace('http:', 'ws:') + 'v2/realtime/socket');
        let received = false;
        let ready = false;
        socket.onMessage(async (raw) => {
            expect(typeof raw).toBe('string');
            const frame = JSON.parse(String(raw));
            if (!received) {
                received = true;
                expect(ticket).toBeDefined();
                expect(frame).toEqual({ id: session, ticket });
                ticket = undefined;
                await host.admit;
                socket.send(JSON.stringify({ ready: true }));
                ready = true;
                return;
            }
            expect(ready).toBe(true);
            host.frames.push(frame);
            if (host.stall) return;
            if (host.failure === 'revoked') return socket.close({ code: 1008 });
            socket.send(
                JSON.stringify({
                    seq: host.failure === 'sequence' ? -1 : frame.seq,
                    pcm: host.play ? playback : '',
                    ms: 51,
                    caption: frame.seq === 0 ? caption : ''
                })
            );
        });
    });
    await page.route('**/v2/**', async (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname.slice(4);
        const reply = (json: unknown) => route.fulfill({ json });
        if (path === 'realtime/status') host.checks++;
        if (path === 'history') host.historyReads++;
        if (path in fixtures) return reply(fixtures[path]);
        if (path === 'realtime/start') {
            host.starts.push(req.postDataJSON());
            return reply({ id: session });
        }
        expect(path).not.toBe('realtime/frame');
        if (path === 'realtime/ticket') {
            expect(req.method()).toBe('POST');
            expect(req.headers().authorization).toBe('Bearer web-test');
            expect(req.postDataJSON()).toEqual({ id: session });
            host.tickets.push(req.postDataJSON());
            ticket = Buffer.alloc(32, host.tickets.length).toString('base64url');
            return reply({ ticket });
        }
        if (path === 'realtime/stop') {
            host.stops.push(req.postDataJSON());
            return reply({ stopped: true });
        }
        if (path === 'voice/transcribe') {
            host.transcriptions.push(req.postDataBuffer()!);
            await host.asr;
            return reply({ text: transcript });
        }
        if (path === 'diagnostics') {
            host.diagnostics.push(req.postDataJSON());
            return reply({});
        }
        if (path === 'turns') {
            host.sends.push(req.postDataJSON());
            host.turn.id = req.postDataJSON().id;
            return reply({ id: host.turn.id, state: 'queued' });
        }
        if (path === `turns/${host.turn.id}/cancel`) {
            host.cancellations++;
            return reply(host.turn);
        }
        if (path === `turns/${host.turn.id}`) return reply(host.turn);
        return route.fulfill({ status: 404, json: {} });
    });
    await page.goto('/');
    await expect(button(page, 'Conversation')).toBeVisible();
    return host;
}

const stopped = (page: Page) => page.evaluate(() => window.talkMic.track?.readyState);
const released = 'ended';

test('Realtime streams while ASR and Core wait; only a clean confirmed mic request reaches Core', async ({
    page
}) => {
    const host = await open(page);
    await expect(button(page, 'Start live audio')).toBeVisible();
    expect(host.starts).toEqual([]);
    expect(await stopped(page)).toBeUndefined();
    await expect(page.getByText(/Calm · Reference clip/)).toBeVisible();
    host.play = true;
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    expect(host.starts).toEqual([{ consent: true }]);
    expect(host.tickets).toEqual([{ id: session }]);
    expect(await page.evaluate(() => window.talkMic.echo)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.talkMic.frames[0])).toBe(3200);
    await page.evaluate(() => window.talkMic.speak());
    await expect(page.getByText(/Overlapping speech skipped/)).toBeVisible();
    expect(host.transcriptions).toEqual([]);
    await button(page, 'Mute Haru').click();
    const played = await page.evaluate(() => window.talkMic.frames.length);
    const mutedAt = host.frames.length;
    await expect.poll(() => host.frames.length).toBeGreaterThan(mutedAt + 7);
    expect(await page.evaluate(() => window.talkMic.frames.length)).toBe(played);
    const asr = Promise.withResolvers<void>();
    host.asr = asr.promise;
    await page.evaluate(() => window.talkMic.speak());
    await expect.poll(() => host.transcriptions.length).toBe(1);
    const wav = host.transcriptions[0];
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(16_000);
    const waiting = host.frames.length;
    await expect.poll(() => host.frames.length).toBeGreaterThan(waiting + 1);
    asr.resolve();
    await expect(page.getByText(transcript)).toBeVisible();
    expect(host.sends).toEqual([]);
    await button(page, 'Confirm & send to Core').click();
    const core = page.getByRole('region', { name: 'TARS Core' });
    await expect(core.getByText('Running')).toBeVisible();
    expect(host.sends).toEqual([
        {
            id: expect.stringMatching(/^[a-f\d-]{36}$/),
            text: transcript,
            voice: { transcript, instructions: '' }
        }
    ]);
    const running = host.frames.length;
    await expect.poll(() => host.frames.length).toBeGreaterThan(running + 1);
    host.turn.text = 'One meeting at 3 PM.';
    host.turn.state = 'done';
    await expect(core.getByText('Verified Core response')).toBeVisible();
    await expect(core.getByText(host.turn.text)).toBeVisible();
    const speech: string[] = [];
    await page.route('**/v2/studio/stream', (route) => {
        speech.push(route.request().postDataJSON().text);
        return route.fulfill({
            json: { id: 'core-speech', pcm: Buffer.alloc(6400, 1).toString('base64'), done: true }
        });
    });
    await button(page, 'Read Core reply aloud').click();
    await expect.poll(() => speech).toEqual([host.turn.text]);
    await expect(button(page, 'Read Core reply aloud')).toBeVisible();
    await page.setViewportSize({ width: 320, height: 700 });
    expect(
        await page
            .getByRole('region', { name: 'Realtime Talk' })
            .evaluate((el) => el.scrollWidth <= el.clientWidth)
    ).toBe(true);
    await page.getByText(/Live diagnostics/).click();
    await expect(page.getByText(/Engine 51 ms/)).toBeVisible();
    await button(page, '4').click();
    await button(page, 'Stop audio').click();
    await expect.poll(() => host.stops).toEqual([{ id: session }]);
    expect(await stopped(page)).toEqual(released);
    expect(host.cancellations).toBe(0);
    for (const [seq, frame] of host.frames.entries()) {
        const bytes = Buffer.from(frame.pcm, 'base64');
        expect(bytes).toHaveLength(6400);
        expect(frame).toEqual({ seq, pcm: bytes.toString('base64') });
    }
    expect(host.frames.some((frame) => Buffer.from(frame.pcm, 'base64').some(Boolean))).toBe(true);
    expect(host.diagnostics).toEqual(
        expect.arrayContaining([
            { id: session, event: 'capture', ms: expect.any(Number) },
            { id: session, event: 'playback', ms: expect.any(Number) },
            { id: session, event: 'speech', ms: expect.any(Number) },
            { id: session, event: 'transcription', ms: expect.any(Number) },
            { id: session, event: 'interruption', count: 1 },
            { id: session, event: 'delegate', turnId: host.turn.id },
            { id: session, event: 'quality', rating: 4 }
        ])
    );
    expect(JSON.stringify(host.diagnostics)).not.toMatch(
        /"(pcm|transcript|caption|text)":|calendar|meeting/
    );
});

test('cancellation is separate from stopping audio and not final until Core confirms', async ({
    page
}) => {
    const host = await open(page);
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    await page.evaluate(() => window.talkMic.speak());
    await button(page, 'Confirm & send to Core').click();
    await expect(page.getByText('Running', { exact: true })).toBeVisible();
    await button(page, 'Stop audio').click();
    expect(host.cancellations).toBe(0);
    await button(page, 'Cancel Core work').click();
    await expect(page.getByText(/Cancellation requested/)).toBeVisible();
    expect(host.cancellations).toBe(1);
    host.turn.state = 'cancelled';
    await expect(page.getByText('Cancelled by Core.')).toBeVisible();
});

test('a missing Core admission can be dismissed without replaying a request', async ({ page }) => {
    const host = await open(page);
    await page.route('**/v2/turns/*', (r) => r.fulfill({ status: 404, json: {} }));
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    await page.evaluate(() => window.talkMic.speak());
    await button(page, 'Confirm & send to Core').click();
    await expect(page.getByText(/Status unknown/)).toBeVisible();
    await button(page, 'Dismiss receipt').click();
    await expect(page.getByText(/Status unknown/)).toHaveCount(0);
    expect(host.sends).toHaveLength(1);
});

test('an unrelated turn cannot be displayed as a verified answer or cause a second submission', async ({
    page
}) => {
    const host = await open(page);
    await page.route(
        '**/v2/turns/*',
        (route) =>
            route.fulfill({
                json: { id: 'different', state: 'done', text: 'Wrong turn' }
            }),
        { times: 1 }
    );
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    await page.evaluate(() => window.talkMic.speak());
    await button(page, 'Confirm & send to Core').click();
    await expect(page.getByText(/Status unknown/)).toBeVisible();
    await expect.poll(() => stopped(page)).toEqual(released);
    await expect(page.getByText('Wrong turn')).toHaveCount(0);
    await expect(page.getByText('Verified Core response')).toHaveCount(0);
    host.turn.state = 'done';
    host.turn.text = 'Correct answer';
    await button(page, 'Check Core status').click();
    await expect(page.getByText('Correct answer')).toBeVisible();
    expect(host.sends).toHaveLength(1);
});

test('only the opted-in verified result is spoken once on its original live mic', async ({
    page
}) => {
    const host = await open(page);
    const spoken: string[] = [];
    await page.route('**/v2/studio/stream', (route) => {
        spoken.push(route.request().postDataJSON().text);
        return route.fulfill({ json: { id: 'answer', pcm: playback, done: true } });
    });
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    await page.evaluate(() => window.talkMic.speak());
    const read = page.getByRole('checkbox', { name: 'Read this reply aloud when ready' });
    await expect(read).not.toBeChecked();
    await read.check();
    await button(page, 'Confirm & send to Core').click();
    await expect(page.getByText('Running', { exact: true })).toBeVisible();
    expect(spoken).toEqual([]);
    host.turn.text = 'Verified reply one';
    host.turn.state = 'done';
    await expect.poll(() => spoken).toEqual(['Verified reply one']);
    await button(page, 'Stop audio').click();
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    expect(spoken).toHaveLength(1);
});
test('a late transcription cannot re-arm confirmation after Stop', async ({ page }) => {
    const host = await open(page);
    const asr = Promise.withResolvers<void>();
    host.asr = asr.promise;
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    await page.evaluate(() => window.talkMic.speak());
    await expect.poll(() => host.transcriptions.length).toBe(1);
    await button(page, 'Stop audio').click();
    asr.resolve();
    await expect.poll(() => stopped(page)).toEqual(released);
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    await expect(button(page, 'Confirm & send to Core')).toHaveCount(0);
    expect(host.sends).toEqual([]);
    await button(page, 'Stop audio').click();
});

test('Realtime waits for ready, pipelines slow frames and bounds outstanding work', async ({
    page
}) => {
    const host = await open(page);
    const admit = Promise.withResolvers<void>();
    host.admit = admit.promise;
    host.stall = true;
    await button(page, 'Start live audio').click();
    await expect.poll(() => host.tickets.length).toBe(1);
    await page.waitForTimeout(210);
    expect(host.frames).toEqual([]);
    admit.resolve();
    await expect.poll(() => host.frames.length).toBeGreaterThan(1);
    await expect.poll(() => host.stops.length).toBe(1);
    expect(host.frames.length).toBeLessThanOrEqual(6);
    expect(await stopped(page)).toEqual(released);
    expect(await page.evaluate(() => window.talkMic.frames)).toEqual([]);
    expect(host.diagnostics).toContainEqual({ id: session, event: 'overrun', count: 1 });
});

test('closing during startup releases a late host admission without sending audio', async ({
    page
}) => {
    const host = await open(page);
    const pending = Promise.withResolvers<void>();
    let arrived = false;
    await page.route('**/v2/realtime/start', async (route) => {
        arrived = true;
        await pending.promise;
        await route.fulfill({ json: { id: session } });
    });
    await button(page, 'Start live audio').click();
    await expect.poll(() => arrived).toBe(true);
    await button(page, 'Settings').click();
    await expect.poll(() => stopped(page)).toEqual(released);
    pending.resolve();
    await expect.poll(() => host.stops).toEqual([{ id: session }]);
    expect(host.frames).toEqual([]);
});

for (const failure of ['hidden', 'revoked', 'sequence', 'interrupt']) {
    test(`Realtime stops capture and playback on ${failure}`, async ({ page }) => {
        const host = await open(page);
        host.play = true;
        await button(page, 'Start live audio').click();
        await expect(page.getByText(caption)).toBeVisible();
        if (failure === 'hidden') {
            await page.evaluate(() => {
                Object.defineProperty(document, 'hidden', { value: true, configurable: true });
                document.dispatchEvent(new Event('visibilitychange'));
            });
        } else if (failure === 'interrupt') {
            await page.evaluate(() => window.dispatchEvent(new Event('tars:interrupt')));
        } else {
            host.failure = failure;
        }
        await expect.poll(() => stopped(page)).toEqual(released);
        await expect.poll(() => host.stops.length).toBe(1);
        await expect(page.getByText(caption)).toHaveCount(0);
        expect(host.sends).toEqual([]);
        await page.evaluate(() => {
            if (document.hidden) Object.defineProperty(document, 'hidden', { value: false });
            document.dispatchEvent(new Event('visibilitychange'));
            window.dispatchEvent(new Event('tars:resume'));
        });
        await expect(button(page, 'Start live audio')).toBeVisible();
        expect(host.starts).toHaveLength(1);
        expect(await stopped(page)).toEqual(released);
    });
}

for (const mode of ['unavailable', 'old host', 'old app'] as const) {
    test(`${mode} keeps Classic Talk and cannot open Realtime`, async ({ page }) => {
        const host = await open(page, mode);
        await expect(page.getByText(/Classic · Realtime/)).toBeVisible();
        await expect(button(page, 'Start live audio')).toHaveCount(0);
        await button(page, 'Start voice conversation').click();
        await expect(page.getByText('Mic on · Listening')).toBeVisible();
        await button(page, 'End voice').click();
        expect(host.starts).toEqual([]);
        if (mode === 'old app') {
            expect(host.checks).toBe(0);
            await button(page, 'Settings').click();
            await expect(page.getByText('Screenshot settings')).toHaveCount(0);
        }
    });
}

test('Classic selection survives tabs and private Talk has no live profile or diagnostics', async ({
    page
}) => {
    const host = await open(page);
    await button(page, 'Classic').click();
    await button(page, 'Settings').click();
    await expect(page.getByText('Realtime Lab')).toHaveCount(0);
    await page.getByRole('navigation', { name: 'Main' }).getByText('Talk').click();
    await expect(button(page, 'Classic')).toHaveAttribute('aria-pressed', 'true');
    await button(page, 'Realtime').click();
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    await button(page, 'Privacy and scope').click();
    await expect.poll(() => stopped(page)).toEqual(released);
    await page.getByRole('switch', { name: /Private conversation/ }).click();
    const checks = host.checks;
    await expect(button(page, 'Start voice conversation')).toBeVisible();
    await expect(button(page, 'Start live audio')).toHaveCount(0);
    await button(page, 'Settings').click();
    await page.getByText('Voice & touch').click();
    await expect(page.getByText('Realtime voice')).toHaveCount(0);
    await expect(page.getByText('Diagnostics', { exact: true })).toHaveCount(0);
    expect(host.checks).toBe(checks);
    expect(host.starts).toHaveLength(1);
});

test('leaving Talk stops capture, but confirmed work follows the user back without reopening the mic', async ({
    page
}) => {
    const host = await open(page);
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    await page.evaluate(() => window.talkMic.speak());
    await button(page, 'Confirm & send to Core').click();
    await expect(page.getByText('Running', { exact: true })).toBeVisible();
    await button(page, 'Settings').click();
    await expect.poll(() => stopped(page)).toEqual(released);
    await page.getByRole('navigation', { name: 'Main' }).getByText('Talk').click();
    await button(page, 'Check Core work').click();
    await expect(page.getByText('Running', { exact: true })).toBeVisible();
    const before = host.historyReads;
    host.turn.text = 'Nothing scheduled.';
    host.turn.state = 'done';
    await expect(page.getByText('Verified Core response')).toBeVisible();
    await expect.poll(() => host.historyReads).toBeGreaterThan(before);
    await expect(page.getByText(host.turn.text)).toBeVisible();
    expect(host.starts).toHaveLength(1);
    expect(host.sends).toHaveLength(1);
    expect(host.cancellations).toBe(0);
});

test('chat mic offers realtime consent without opening the mic; Classic is always explicit', async ({
    page
}) => {
    const host = await open(page);
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(button(page, 'Start live audio')).toBeInViewport();
    await expect(button(page, 'Conversation')).toBeInViewport();
    await button(page, 'Conversation').click();
    await page.locator('.chatComposer').getByRole('button', { name: 'Talk', exact: true }).click();
    await expect(page.getByText(/Stream your mic to your host/)).toBeVisible();
    expect(await stopped(page)).toBeUndefined();
    await button(page, 'Classic').click();
    await button(page, 'Start voice conversation').click();
    await expect(page.getByText('Mic on · Listening')).toBeVisible();
    await button(page, 'End voice').click();
    expect(host.starts).toHaveLength(0);
});

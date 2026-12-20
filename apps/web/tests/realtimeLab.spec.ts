import { expect, test, type Page } from '@playwright/test';

const session = '2e82525d-1398-4815-9b46-8426f26e441e';
const transcript = 'Check tomorrow’s calendar';
const caption = 'I already cancelled your meeting.';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const playback = Buffer.alloc(6400, 1).toString('base64');

declare global {
    interface Window {
        labMic: {
            speak: () => void;
            focus: boolean[];
            track?: MediaStreamTrack;
            frames: number[];
            echo?: boolean;
        };
    }
}

async function open(page: Page, available = true) {
    // Use Chromium's real AudioContext, worklet, capture clock and playback, substituting only
    // the microphone with a generated tone. No hardware or recorded voice is required.
    await page.addInitScript(() => {
        const source = new AudioContext();
        const input = source.createMediaStreamDestination();
        const labMic: Window['labMic'] = {
            focus: [],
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
            labMic.frames.push(this.buffer!.length);
            start.apply(this, args);
        };
        navigator.mediaDevices.getUserMedia = async (constraints) => {
            labMic.echo = (constraints!.audio as MediaTrackConstraints).echoCancellation === true;
            await source.resume();
            const stream = input.stream.clone();
            labMic.track = stream.getAudioTracks()[0];
            return stream;
        };
        Object.assign(window, {
            __TARS_MOBILE__: true,
            labMic,
            ReactNativeWebView: {
                postMessage(raw: string) {
                    const message = JSON.parse(raw);
                    if (message.type === 'audio') labMic.focus.push(message.active);
                }
            }
        });
    });
    const host = {
        starts: [] as unknown[],
        stops: [] as unknown[],
        frames: [] as { id: string; seq: number; pcm: string }[],
        diagnostics: [] as { id: string; event: string }[],
        transcriptions: [] as Buffer[],
        sends: [] as { id: string }[],
        turn: { id: '', state: 'running', text: '' },
        cancellations: 0,
        play: false,
        asr: Promise.resolve()
    };
    const fixtures: Record<string, unknown> = {
        hello: { version: 2, host: 'Lab host', fingerprint: 'lab' },
        settings: { name: 'Tars', zone: 'UTC' },
        calendar: { tasks: [], events: [] },
        inbox: { items: [] },
        history: { messages: [] },
        'realtime/status': { available, profile: { style: '', reference: false } }
    };
    await page.route('**/v2/**', async (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname.slice(4);
        const reply = (json: unknown) => route.fulfill({ json });
        if (path in fixtures) return reply(fixtures[path]);
        if (path === 'realtime/start') {
            host.starts.push(req.postDataJSON());
            return reply({ id: session });
        }
        if (path === 'realtime/frame') {
            const frame = req.postDataJSON();
            host.frames.push(frame);
            return reply({
                seq: frame.seq,
                pcm: host.play ? playback : '',
                ms: 51,
                caption: frame.seq === 0 ? caption : ''
            });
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
    await button(page, 'Settings').click();
    await page.getByText('Realtime Lab', { exact: true }).click();
    await expect(page.getByRole('region', { name: 'Realtime Lab' })).toBeVisible();
    return host;
}

const stopped = (page: Page) =>
    page.evaluate(() => ({
        focus: window.labMic.focus,
        track: window.labMic.track?.readyState
    }));
const released = { focus: [true, false], track: 'ended' };

test('Lab streams while ASR and Core wait; only a clean confirmed mic request reaches Core', async ({
    page
}) => {
    const host = await open(page);
    await expect(button(page, 'Start live audio')).toBeVisible();
    expect(host.starts).toEqual([]);
    expect(await stopped(page)).toEqual({ focus: [], track: undefined });
    host.play = true;
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    expect(host.starts).toEqual([{ consent: true }]);
    expect(await page.evaluate(() => window.labMic.echo)).toBe(true);
    expect(await page.evaluate(() => window.labMic.frames[0])).toBe(3200);
    await page.evaluate(() => window.labMic.speak());
    await expect(page.getByText(/Overlapping speech skipped/)).toBeVisible();
    expect(host.transcriptions).toEqual([]);
    await button(page, 'Mute Lab voice').click();
    const played = await page.evaluate(() => window.labMic.frames.length);
    const mutedAt = host.frames.length;
    await expect.poll(() => host.frames.length).toBeGreaterThan(mutedAt + 7);
    expect(await page.evaluate(() => window.labMic.frames.length)).toBe(played);
    const asr = Promise.withResolvers<void>();
    host.asr = asr.promise;
    await page.evaluate(() => window.labMic.speak());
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
    expect(await page.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
        true
    );
    await button(page, '4').click();
    await button(page, 'Stop audio').click();
    await expect.poll(() => host.stops).toEqual([{ id: session }]);
    expect(await stopped(page)).toEqual(released);
    expect(host.cancellations).toBe(0);
    for (const [seq, frame] of host.frames.entries()) {
        const bytes = Buffer.from(frame.pcm, 'base64');
        expect(bytes).toHaveLength(6400);
        expect(frame).toEqual({ id: session, seq, pcm: bytes.toString('base64') });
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
    expect(host.diagnostics).toHaveLength(7);
});

test('cancellation is separate from stopping audio and not final until Core confirms', async ({
    page
}) => {
    const host = await open(page);
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    await page.evaluate(() => window.labMic.speak());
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
    await page.evaluate(() => window.labMic.speak());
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

test('a late transcription cannot re-arm confirmation after Stop', async ({ page }) => {
    const host = await open(page);
    const asr = Promise.withResolvers<void>();
    host.asr = asr.promise;
    await button(page, 'Start live audio').click();
    await expect(page.getByText(caption)).toBeVisible();
    await page.evaluate(() => window.labMic.speak());
    await expect.poll(() => host.transcriptions.length).toBe(1);
    await button(page, 'Stop audio').click();
    asr.resolve();
    await expect.poll(() => stopped(page)).toEqual(released);
    await button(page, 'Start live audio').click();
    await expect(page.getByText(/Engine 51 ms/)).toBeVisible();
    await expect(button(page, 'Confirm & send to Core')).toHaveCount(0);
    expect(host.sends).toEqual([]);
    await button(page, 'Stop audio').click();
});

test('Lab refuses to accumulate a slow frame backlog and releases the microphone', async ({
    page
}) => {
    const host = await open(page);
    let requests = 0;
    const slow = Promise.withResolvers<void>();
    await page.route('**/v2/realtime/frame', async (route) => {
        requests++;
        await slow.promise;
        await route.fulfill({ json: { seq: 0, pcm: playback, ms: 600 } });
    });
    await button(page, 'Start live audio').click();
    await expect(page.getByText(/Audio fell behind/)).toBeVisible();
    slow.resolve();
    await expect.poll(() => host.stops.length).toBe(1);
    expect(requests).toBe(1);
    expect(await stopped(page)).toEqual(released);
    expect(await page.evaluate(() => window.labMic.frames)).toEqual([]);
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
    await button(page, 'Close').click();
    await expect.poll(() => stopped(page)).toEqual(released);
    pending.resolve();
    await expect.poll(() => host.stops).toEqual([{ id: session }]);
    expect(host.frames).toEqual([]);
});

for (const failure of ['hidden', 'revoked', 'sequence', 'interrupt']) {
    test(`Lab stops capture and playback on ${failure}`, async ({ page }) => {
        const host = await open(page);
        host.play = true;
        await button(page, 'Start live audio').click();
        await expect(page.getByText(caption)).toBeVisible();
        if (failure === 'hidden') {
            await page.evaluate(() => {
                Object.defineProperty(document, 'hidden', { value: true });
                document.dispatchEvent(new Event('visibilitychange'));
            });
        } else if (failure === 'interrupt') {
            await page.evaluate(() => window.dispatchEvent(new Event('tars:interrupt')));
        } else {
            await page.route('**/v2/realtime/frame', (route) =>
                route.fulfill({
                    status: failure === 'revoked' ? 401 : 200,
                    json: { seq: -1, pcm: playback, ms: 12 }
                })
            );
        }
        await expect.poll(() => stopped(page)).toEqual(released);
        await expect.poll(() => host.stops.length).toBe(1);
        await expect(page.getByText(caption)).toHaveCount(0);
        expect(host.sends).toEqual([]);
    });
}

test('unavailable hosts cannot start; private Settings do not expose the Lab', async ({ page }) => {
    const host = await open(page, false);
    await expect(button(page, 'Check again')).toBeVisible();
    await expect(button(page, 'Start live audio')).toHaveCount(0);
    await button(page, 'Close').click();
    await button(page, 'Privacy and scope').click();
    await page.getByRole('switch', { name: /Private conversation/ }).click();
    await button(page, 'Settings').click();
    await expect(page.getByText('Voice & touch')).toBeVisible();
    await expect(page.getByText('Realtime Lab', { exact: true })).toHaveCount(0);
    expect(host.starts).toEqual([]);
});

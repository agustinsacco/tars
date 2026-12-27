import { expect, test, type Page } from '@playwright/test';
import { wav } from '../src/wav';

const session = '2e82525d-1398-4815-9b46-8426f26e441e';
const transcript = 'Check tomorrow’s calendar';
const partial = 'Check tomorrow';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const playback = Buffer.alloc(6400, 1).toString('base64');
/** Samples left of `playback` at the default speaking speed. */
const spoken = Math.round(3200 / 1.2);

declare global {
    interface Window {
        talkMic: {
            speak: (seconds?: number) => void;
            track?: MediaStreamTrack;
            frames: number[];
            echo?: boolean;
        };
    }
}

async function open(
    page: Page,
    mode: 'live' | 'unavailable' | 'old host' | 'old app' = 'live',
    alias = false
) {
    // Use Chromium's real AudioContext, worklet, capture clock and playback, substituting only
    // the microphone with a generated tone. No hardware or recorded voice is required.
    await page.addInitScript((oldApp) => {
        const source = new AudioContext();
        const input = source.createMediaStreamDestination();
        const talkMic: Window['talkMic'] = {
            frames: [],
            speak(seconds = 0.36) {
                const tone = source.createOscillator();
                tone.connect(input);
                tone.start();
                tone.stop(source.currentTime + seconds);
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
        frames: [] as { seq: number; pcm: string; muted: boolean }[],
        replies: [] as {
            partial?: string;
            final?: string;
            speaking?: boolean;
            skipped?: boolean;
        }[],
        /** Answers every later frame with the same recognition result, as a talking owner does. */
        steady: undefined as { partial?: string; speaking?: boolean } | undefined,
        speech: [] as string[],
        speechPcm: playback,
        poll: [] as string[],
        turns: new Map<
            string,
            {
                id: string;
                text: string;
                state: string;
                activity?: string;
                speech?: { text: string; progress?: true }[];
            }
        >(),
        tickets: [] as unknown[],
        admit: Promise.resolve(),
        failure: '',
        stall: false,
        pause: undefined as Promise<void> | undefined,
        checks: 0,
        historyReads: 0,
        diagnostics: [] as { id: string; event: string; turnId?: string }[],
        sends: [] as { id: string }[],
        turn: { id: '', state: 'running', text: '', activity: '' },
        cancellations: 0,
        admission: 200
    };
    const fixtures: Record<string, unknown> = {
        hello: { version: 2, host: 'Talk host', fingerprint: 'talk' },
        settings: { name: 'Tars', zone: 'UTC' },
        calendar: { tasks: [], events: [] },
        inbox: { items: [] },
        history: { messages: [] },
        'realtime/status': {
            available: mode !== 'unavailable',
            stream: mode === 'old host' ? 1 : 2,
            language: 'auto',
            pauseMs: 820
        }
    };
    let ticket: string | undefined;
    await page.routeWebSocket('**/v2/realtime/socket', (socket) => {
        expect(socket.protocols()).toEqual([]);
        expect(socket.url()).toBe(
            new URL('/v2/realtime/socket', page.url()).href.replace('http:', 'ws:')
        );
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
            await host.pause;
            if (host.failure === 'revoked') return socket.close({ code: 1008 });
            socket.send(
                JSON.stringify({
                    seq: host.failure === 'sequence' ? -1 : frame.seq,
                    pcm: host.failure === 'legacy' ? playback : '',
                    ms: 51,
                    speaking: false,
                    ...(frame.muted
                        ? { final: 'echo must not send' }
                        : (host.replies.shift() ?? host.steady))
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
        expect(path).not.toBe('voice/transcribe');
        if (path === 'studio/stream') {
            host.speech.push(req.postDataJSON().text);
            return reply({ id: 'studio-speech', pcm: host.speechPcm, done: true });
        }
        if (path === 'diagnostics') {
            host.diagnostics.push(req.postDataJSON());
            return reply({});
        }
        if (path === 'turns') {
            host.sends.push(req.postDataJSON());
            host.turn = { id: req.postDataJSON().id, state: 'running', text: '', activity: '' };
            host.turns.set(host.turn.id, host.turn);
            if (host.admission !== 200)
                return route.fulfill({
                    status: host.admission,
                    json: { error: 'private error details' }
                });
            return reply({ id: host.turn.id, state: 'queued' });
        }
        if (path === `turns/${host.turn.id}/cancel`) {
            host.cancellations++;
            return reply(host.turn);
        }
        if (path.startsWith('turns/')) {
            const id = path.slice(6);
            host.poll.push(id);
            return reply(host.turns.get(id));
        }
        return route.fulfill({ status: 404, json: {} });
    });
    await page.goto(alias ? '/dev/' : '/');
    await expect(button(page, 'Start voice conversation')).toBeVisible();
    return host;
}

test('default conversation starts only on a mic tap and returns to the same chat', async ({
    page
}) => {
    const host = await open(page);
    await expect(page.getByText('DEV', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Talk mode' })).toHaveCount(0);
    await expect(page.getByText('Classic', { exact: true })).toHaveCount(0);
    const mic = button(page, 'Start voice conversation');
    await expect(mic).toHaveAccessibleDescription(/Mic streams to your host/);
    expect(host.starts).toEqual([]);
    await page.getByRole('textbox', { name: 'Message Tars' }).fill('Unsent personal draft');
    await mic.click();
    await expect(page.getByText('Mic on · Live')).toBeVisible();
    await button(page, 'Mute mic').click();
    await expect.poll(() => page.evaluate(() => window.talkMic.track?.enabled)).toBe(false);
    const mark = host.frames.length;
    await expect.poll(() => host.frames.length).toBeGreaterThan(mark + 3);
    for (const frame of host.frames.slice(mark + 2)) {
        expect(frame.muted).toBe(true);
        expect(Buffer.from(frame.pcm, 'base64').every((x) => x === 0)).toBe(true);
    }
    await button(page, 'Unmute mic').click();
    await expect.poll(() => page.evaluate(() => window.talkMic.track?.enabled)).toBe(true);
    expect(host.starts).toEqual([{ consent: true, stream: 2 }]);
    await button(page, 'Type').click();
    await expect(mic).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message Tars' })).toHaveValue(
        'Unsent personal draft'
    );
    expect(host.sends).toEqual([]);
    await expect.poll(() => stopped(page)).toBe('ended');
    await expect.poll(() => host.stops.length).toBe(1);
    await button(page, 'Settings').click();
    await page.getByText('Updates', { exact: true }).click();
    await expect(page.getByRole('link', { name: /tars\.apk/ })).toHaveAttribute(
        'href',
        'https://tars.saccolabs.com/tars.apk'
    );
    await expect(page.getByRole('link', { name: /Latest release/ })).toBeVisible();
    expect(host.starts).toHaveLength(1);
});

test('spoken personality changes require one explicit review and patch only the named trait', async ({
    page
}) => {
    const host = await open(page, 'live', true);
    const writes: unknown[] = [];
    await page.route('**/v2/settings', (route) => {
        if (route.request().method() === 'PATCH') writes.push(route.request().postDataJSON());
        return route.fulfill({
            json: {
                name: 'TARS',
                tone: 'Dry',
                detail: 'Short',
                zone: 'UTC',
                personality: {
                    humor: 75,
                    sarcasm: 60,
                    warmth: 70,
                    directness: 90,
                    formality: 10,
                    initiative: 60,
                    verbosity: 30
                }
            }
        });
    });
    await button(page, 'Start voice conversation').click();
    await expect(page.getByText('Mic on · Live')).toBeVisible();
    host.replies.push({ final: 'Set humor to 75%' });
    await expect.poll(() => host.sends.length).toBe(1);
    Object.assign(host.turn, {
        state: 'done',
        text: 'Set humor to 75%? Confirm on screen. Nothing changed yet.'
    });
    const apply = button(page, 'Apply humor · 75% on all devices');
    await expect(apply).toBeVisible();
    expect(writes).toEqual([]);
    await apply.click();
    await expect(page.getByText('Saved humor at 75% for voice and text.')).toBeVisible();
    expect(writes).toEqual([{ personality: { humor: 75 } }]);
    await button(page, 'Type').click();
    await button(page, 'Settings').click();
    await page.getByText('Assistant', { exact: true }).first().click();
    await expect(page.getByRole('slider')).toHaveCount(7);
    await page.getByRole('slider', { name: 'Humor', exact: true }).press('Home');
    await expect(page.getByRole('slider', { name: 'Sarcasm' })).toBeDisabled();
    await button(page, 'Use TARS defaults').click();
    await expect(page.getByRole('slider', { name: 'Humor', exact: true })).toHaveValue('75');
});

test('default phone layout has a single voice entry and keeps fallback under Advanced', async ({
    page
}) => {
    await page.setViewportSize({ width: 375, height: 760 });
    const host = await open(page, 'unavailable', true);
    await expect(button(page, 'Voice settings')).toBeVisible();
    await expect(page.getByText('Classic', { exact: true })).toHaveCount(0);
    await expect(button(page, 'Start voice conversation')).toBeInViewport();
    await button(page, 'Settings').click();
    await page.getByRole('button', { name: /^Voice Voice Studio/ }).click();
    const panel = page.getByRole('dialog', { name: 'Voice' });
    await expect(panel.getByText('Voice Studio', { exact: true })).toBeVisible();
    await expect(panel.getByText('Listening & recognition')).toBeVisible();
    await expect(panel.getByText(/Classic/)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByText('Advanced', { exact: true }).click();
    await expect(page.getByText('Classic fallback')).toBeVisible();
    expect(host.starts).toEqual([]);
});

test('desktop can collapse and restore both side panels', async ({ page }) => {
    await page.setViewportSize({ width: 1380, height: 820 });
    await open(page, 'live', true);
    for (const [label, panel] of [
        ['Navigation', '.sidebar'],
        ['Attention panel', '.aside']
    ]) {
        await button(page, label).click();
        await expect(page.locator(panel)).toBeHidden();
        await expect(button(page, 'Start voice conversation')).toBeInViewport();
        await button(page, label).click();
        await expect(page.locator(panel)).toBeVisible();
    }
});

const stopped = (page: Page) => page.evaluate(() => window.talkMic.track?.readyState);
const released = 'ended';

async function classic(page: Page) {
    await button(page, 'Settings').click();
    await page.getByText('Advanced', { exact: true }).click();
    await page.getByText('Classic fallback').click();
    await button(page, 'Start Classic voice').click();
}
async function start(page: Page) {
    await page.getByRole('button', { name: /^Start (?:voice conversation|live audio)$/ }).click();
    await expect(page.getByText('Mic on · Live')).toBeVisible();
}
async function submit(
    page: Page,
    host: Awaited<ReturnType<typeof open>>,
    text: string = transcript
) {
    await start(page);
    host.replies.push({ final: text });
    await expect(page.getByText('Running', { exact: true })).toBeVisible();
}

test('stream 2 sends one automatic personal turn per final and reads only the matching completed reply', async ({
    page
}) => {
    const host = await open(page);
    await expect(button(page, 'Start voice conversation')).toHaveAccessibleDescription(
        /Mic streams to your host.*save turns.*look things up.*wait for your OK.*aloud/
    );
    expect(host.starts).toEqual([]);
    expect(await stopped(page)).toBeUndefined();
    await start(page);
    expect(host.starts).toEqual([{ consent: true, stream: 2 }]);
    expect(host.tickets).toEqual([{ id: session }]);
    expect(await page.evaluate(() => window.talkMic.echo)).toBe(true);
    await page.evaluate(() => window.talkMic.speak());
    host.replies.push({ speaking: true, partial });
    await expect(page.getByText(partial)).toBeVisible();
    expect(host.sends).toEqual([]);
    host.replies.push({ skipped: true, final: 'skip this' });
    await expect(page.getByText(/Speech skipped/)).toBeVisible();
    expect(host.sends).toEqual([]);
    host.replies.push({ speaking: true, partial }, { final: transcript }, { final: transcript });
    const receipt = page.getByRole('region', { name: 'Live turn' });
    await expect(receipt.getByText('Running')).toBeVisible();
    host.turn.activity = 'Checking calendar';
    await expect(receipt.getByText('Checking calendar')).toBeVisible();
    expect(host.sends).toEqual([
        {
            id: expect.stringMatching(/^[a-f\d-]{36}$/),
            text: transcript,
            voice: { transcript, instructions: '', live: true }
        }
    ]);
    expect(host.speech).toEqual([]);
    const history = host.historyReads;
    host.turn.text = 'One meeting at 3 PM.';
    host.turn.state = 'done';
    await expect(receipt.getByText(host.turn.text)).toBeVisible();
    await expect.poll(() => host.historyReads).toBeGreaterThan(history);
    await expect.poll(() => host.speech).toEqual([host.turn.text]);
    await expect.poll(() => page.evaluate(() => window.talkMic.frames)).toEqual([spoken]);
    await expect.poll(() => host.frames.filter((f) => f.muted).length).toBeGreaterThan(1);
    await page.setViewportSize({ width: 320, height: 700 });
    expect(
        await page
            .getByRole('region', { name: 'Live Talk' })
            .evaluate((el) => el.scrollWidth <= el.clientWidth)
    ).toBe(true);
    await page.getByText(/Live diagnostics/).click();
    await expect(page.getByText(/Engine 51 ms/)).toBeVisible();
    await button(page, '4').click();
    await button(page, 'Stop audio').click();
    await expect.poll(() => host.stops).toEqual([{ id: session }]);
    expect(await stopped(page)).toEqual(released);
    expect(host.cancellations).toBe(0);
    expect(host.sends).toHaveLength(1);
    for (const [seq, frame] of host.frames.entries()) {
        const bytes = Buffer.from(frame.pcm, 'base64');
        expect(bytes).toHaveLength(6400);
        if (frame.muted) expect(bytes.some(Boolean)).toBe(false);
        expect(frame).toEqual({ seq, pcm: bytes.toString('base64'), muted: expect.any(Boolean) });
    }
    expect(host.frames.some((frame) => Buffer.from(frame.pcm, 'base64').some(Boolean))).toBe(true);
    expect(host.diagnostics).toEqual(
        expect.arrayContaining([
            { id: session, event: 'capture', ms: expect.any(Number) },
            { id: session, event: 'speech', ms: expect.any(Number) },
            { id: session, event: 'delegate', turnId: host.turn.id },
            { id: session, event: 'quality', rating: 4 }
        ])
    );
    expect(JSON.stringify(host.diagnostics)).not.toMatch(
        /"(pcm|transcript|caption|text)":|calendar|meeting/
    );
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toMatch(
        /calendar|meeting/
    );
});

test('seven completed replies play once each despite local noise before delivery and during synthesis', async ({
    page
}) => {
    const host = await open(page);
    await start(page);
    const synthesis = Promise.withResolvers<void>();
    await page.route('**/v2/studio/stream', async (route) => {
        const { text } = route.request().postDataJSON();
        host.speech.push(text);
        if (text === 'Answer 5') await synthesis.promise;
        await route.fulfill({ json: { id: 'stream', pcm: playback, done: true } });
    });
    const events = (id: string) =>
        host.diagnostics.filter((d) => d.turnId === id).map((d) => d.event);
    for (let i = 0; i < 7; i++) {
        host.replies.push({ final: `Request ${i}` });
        await expect.poll(() => host.sends.length, { intervals: [50] }).toBe(i + 1);
        const turn = host.turn;
        const done = () => Object.assign(turn, { state: 'done', text: `Answer ${i}` });
        if (i === 5) {
            done();
            await expect.poll(() => host.speech.length).toBe(i + 1);
        }
        if (i === 2 || i === 5) {
            const ack = Promise.withResolvers<void>();
            host.pause = ack.promise;
            const before = host.frames.length;
            await page.evaluate(() => window.talkMic.speak(0.14));
            await expect
                .poll(
                    () =>
                        host.frames
                            .slice(before)
                            .filter((f) => Buffer.from(f.pcm, 'base64').some(Boolean)).length,
                    { intervals: [30] }
                )
                .toBeGreaterThan(0);
            await page.waitForTimeout(140);
            if (i === 2) done();
            else synthesis.resolve();
            await expect
                .poll(() => events(turn.id), { intervals: [30] })
                .toContain('playback_wait');
            expect(await page.evaluate(() => window.talkMic.frames.length)).toBe(i);
            ack.resolve();
        } else done();
        await expect
            .poll(() => host.diagnostics.filter((d) => d.event === 'mic_ready').length, {
                intervals: [50]
            })
            .toBe(i + 1);
        expect(events(turn.id)).toEqual(
            expect.arrayContaining([
                'playback_pending',
                'playback_prepare',
                'playback_web',
                'playback_drained',
                'playback_end'
            ])
        );
    }
    expect(host.speech).toEqual(Array.from({ length: 7 }, (_, i) => `Answer ${i}`));
    expect(await page.evaluate(() => window.talkMic.frames)).toEqual(Array(7).fill(spoken));
    expect(host.diagnostics.filter((d) => d.event.startsWith('playback_cancel'))).toEqual([]);
    expect(JSON.stringify(host.diagnostics)).not.toMatch(/Answer|Request|pcm|transcript|caption/);
    await button(page, 'Stop audio').click();
});

test('a prepared reply waits while the owner talks and gives way to their next request', async ({
    page
}) => {
    const host = await open(page);
    await submit(page, host);
    const ack = Promise.withResolvers<void>();
    host.pause = ack.promise;
    await page.evaluate(() => window.talkMic.speak(0.2));
    await page.waitForTimeout(180);
    const turnId = host.turn.id;
    Object.assign(host.turn, { state: 'done', text: 'Stale reply' });
    await expect
        .poll(() => host.diagnostics.map((d) => d.event), { intervals: [30] })
        .toContain('playback_wait');
    host.steady = { speaking: true, partial: 'Correction' };
    ack.resolve();
    await expect(page.getByText('Correction')).toBeVisible();
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.talkMic.frames)).toEqual([]);
    host.steady = undefined;
    host.replies.push({ final: 'New request' });
    await expect.poll(() => host.sends.length).toBe(2);
    expect(host.diagnostics).toContainEqual({
        id: session,
        turnId,
        event: 'playback_cancel_superseded'
    });
    // The host tells the model that its last answer went unheard.
    expect(host.sends[1]).toMatchObject({ voice: { overlap: true } });
    Object.assign(host.turn, { state: 'done', text: 'Fresh reply' });
    await expect.poll(() => host.diagnostics.map((d) => d.event)).toContain('playback_drained');
    expect(await page.evaluate(() => window.talkMic.frames)).toEqual([spoken]);
    expect(host.speech).toEqual(['Stale reply', 'Fresh reply']);
    expect(host.diagnostics.map((d) => d.event)).toContain('speech_to_answer');
    expect(
        host.diagnostics.some(
            (d) =>
                d.turnId === turnId &&
                ['playback_fallback', 'playback_web', 'playback_drained'].includes(d.event)
        )
    ).toBe(false);
    await button(page, 'Stop audio').click();
});

test('a sound does not stop a reply, words do, and what was said over it is a normal request', async ({
    page
}) => {
    const host = await open(page);
    host.speechPcm = Buffer.alloc(24000 * 2 * 12, 1).toString('base64');
    await submit(page, host);
    Object.assign(host.turn, { state: 'done', text: 'One long answer' });
    const speaking = page.getByRole('heading', { name: 'Speaking' });
    await expect(speaking).toBeVisible();
    await expect.poll(() => host.frames.filter((f) => f.muted).length).toBeGreaterThan(1);
    const before = host.frames.length;
    await page.evaluate(() => window.talkMic.speak(1.2));
    // Recognition hears the sound itself, not silence, and finds no words in it.
    await expect
        .poll(
            () =>
                host.frames
                    .slice(before)
                    .filter((f) => !f.muted && Buffer.from(f.pcm, 'base64').some(Boolean)).length
        )
        .toBeGreaterThan(3);
    const events = () => host.diagnostics.map((d) => d.event);
    await expect.poll(events).toContain('noise_ignored');
    await expect(speaking).toBeVisible();
    expect(events()).not.toContain('interruption');
    // A nod and an echo of the reply are words too, but not the owner taking over.
    await page.evaluate(() => window.talkMic.speak(0.6));
    host.replies.push({ speaking: true, partial: 'yeah' }, { final: 'Yeah.' });
    await expect.poll(() => host.replies.length).toBe(0);
    await page.evaluate(() => window.talkMic.speak(0.6));
    host.replies.push({ speaking: true, partial: 'one lo' }, { final: 'one long answer' });
    await expect.poll(events).toContain('echo_skipped');
    await expect(speaking).toBeVisible();
    expect(events()).not.toContain('interruption');
    expect(host.sends).toHaveLength(1);

    await page.evaluate(() => window.talkMic.speak(1));
    host.replies.push(
        { speaking: true, partial: 'And' },
        { speaking: true, partial: 'And Fri' },
        { final: 'And Friday?' }
    );
    await expect.poll(() => host.sends.length).toBe(2);
    await expect(speaking).toBeHidden();
    expect(host.diagnostics).toContainEqual({ id: session, event: 'interruption', count: 1 });
    expect(host.diagnostics).toContainEqual({
        id: session,
        turnId: host.sends[0].id,
        event: 'playback_cancel_speech'
    });
    expect(host.sends[1]).toMatchObject({
        text: 'And Friday?',
        voice: { live: true, overlap: true }
    });
    expect(host.diagnostics).toContainEqual(expect.objectContaining({ event: 'overlap' }));
    await button(page, 'Stop audio').click();
    expect(host.speech).toEqual(['One long answer']);
});

test('speaks while it works, talks meanwhile and still brings the result of the first request', async ({
    page
}) => {
    const host = await open(page);
    await submit(page, host, 'Check my email');
    const mail = host.turn;
    const checking = { text: 'Checking your email.', progress: true as const };
    Object.assign(mail, { speech: [checking] });
    await expect.poll(() => host.speech).toEqual(['Checking your email.']);
    await expect(page.getByRole('heading', { name: 'Speaking' })).toBeHidden();
    host.replies.push({ final: 'How long will it take?' });
    await expect.poll(() => host.sends.length).toBe(2);
    Object.assign(host.turn, {
        state: 'done',
        text: 'A few seconds.',
        speech: [{ text: 'A few seconds.' }]
    });
    await expect.poll(() => host.speech.length).toBe(2);
    // The first sentence is read before the rest exists.
    const first = { text: 'You have two emails.' };
    Object.assign(mail, { speech: [checking, first] });
    await expect.poll(() => host.speech.length).toBe(3);
    const second = { text: 'One is from Lee.' };
    Object.assign(mail, {
        state: 'done',
        text: 'You have two emails. One is from Lee.',
        speech: [checking, first, second]
    });
    await expect
        .poll(() => host.speech)
        .toEqual([
            'Checking your email.',
            'A few seconds.',
            'You have two emails.',
            'One is from Lee.'
        ]);
    await button(page, 'Stop audio').click();
});

test('goes on with a reply when the words over it came to nothing', async ({ page }) => {
    const host = await open(page);
    await submit(page, host);
    host.speechPcm = Buffer.alloc(24000 * 2 * 4, 1).toString('base64');
    Object.assign(host.turn, {
        state: 'done',
        text: 'One long answer.',
        speech: [{ text: 'One long answer.' }]
    });
    await expect(page.getByRole('heading', { name: 'Speaking' })).toBeVisible();
    await expect.poll(() => host.frames.filter((f) => f.muted).length).toBeGreaterThan(1);
    host.speechPcm = playback;
    await page.evaluate(() => window.talkMic.speak(0.5));
    host.replies.push({ speaking: true, partial: 'What' });
    await expect.poll(() => host.speech).toEqual(['One long answer.', 'One long answer.']);
    await expect.poll(() => host.diagnostics.map((d) => d.event)).toContain('playback_drained');
    expect(host.sends).toHaveLength(1);
    await button(page, 'Stop audio').click();
});

test('a correction while waiting supersedes speech without cancelling or losing the old receipt', async ({
    page
}) => {
    const host = await open(page);
    await submit(page, host);
    const first = host.turn;
    host.steady = { partial: 'Actually', speaking: true };
    await expect(page.getByText('Actually')).toBeVisible();
    Object.assign(first, { state: 'done', text: 'Superseded answer' });
    await expect(page.getByText('Superseded answer')).toBeVisible();
    expect(await page.evaluate(() => window.talkMic.frames)).toEqual([]);
    host.steady = undefined;
    host.replies.push({ final: 'Actually check Friday.' });
    await expect.poll(() => host.sends.length).toBe(2);
    const second = host.turn;
    host.replies.push({ final: 'Not Friday, Sunday.' });
    await expect.poll(() => host.sends.length).toBe(3);
    await expect(page.getByText('Running', { exact: true })).toHaveCount(2);
    Object.assign(second, { state: 'done', text: 'Friday result' });
    Object.assign(host.turn, { state: 'done', text: 'Sunday result' });
    await expect(page.getByText('Friday result')).toBeVisible();
    await expect.poll(() => host.speech.at(-1)).toBe('Sunday result');
    expect(await page.evaluate(() => window.talkMic.frames)).toHaveLength(1);
    expect(host.cancellations).toBe(0);
    await button(page, 'Stop audio').click();
});

test('a cancelled or stale turn stays silent even when the host races cancellation', async ({
    page
}) => {
    const host = await open(page);
    await submit(page, host);
    await button(page, 'Cancel work').click();
    await expect(page.getByText(/Cancellation requested/)).toBeVisible();
    Object.assign(host.turn, { state: 'done', text: 'Finished during cancellation' });
    await expect(page.getByText('Finished during cancellation')).toBeVisible();
    await button(page, 'Stop audio').click();
    await start(page);
    await expect.poll(() => host.tickets.length).toBe(2);
    await button(page, 'Stop audio').click();
    expect(host.speech).toEqual([]);
});

test('audio stop and work cancellation are separate, and cancellation is not final until confirmed', async ({
    page
}) => {
    const host = await open(page);
    await submit(page, host);
    await button(page, 'Stop audio').click();
    expect(host.cancellations).toBe(0);
    await button(page, 'Cancel work').click();
    await expect(page.getByText(/Cancellation requested/)).toBeVisible();
    expect(host.cancellations).toBe(1);
    host.turn.state = 'cancelled';
    await expect(page.getByText('Cancelled.')).toBeVisible();
});

for (const status of [400, 503])
    test(`admission ${status} stops capture and never replays or speaks`, async ({ page }) => {
        const host = await open(page);
        host.admission = status;
        await start(page);
        host.replies.push({ final: transcript });
        await expect.poll(() => stopped(page)).toBe(released);
        if (status === 400) {
            await expect(page.getByText('Request rejected.')).toBeVisible();
            expect(host.poll).toEqual([]);
        } else {
            Object.assign(host.turn, { state: 'done', text: 'Recovered by ID' });
            await expect(page.getByText('Recovered by ID')).toBeVisible();
            expect(new Set(host.poll)).toEqual(new Set([host.turn.id]));
        }
        expect(host.speech).toEqual([]);
        expect(host.sends).toHaveLength(1);
        await expect(page.getByText('private error details')).toHaveCount(0);
    });

test('a missing admission can be dismissed without replaying a request', async ({ page }) => {
    const host = await open(page);
    await page.route('**/v2/turns/*', (r) => r.fulfill({ status: 404, json: {} }));
    await start(page);
    host.replies.push({ final: transcript });
    await expect(page.getByText(/Status unknown/)).toBeVisible();
    await expect.poll(() => stopped(page)).toBe(released);
    await button(page, 'Dismiss receipt').click();
    await expect(page.getByText(/Status unknown/)).toHaveCount(0);
    expect(host.sends).toHaveLength(1);
});

test('an unrelated turn cannot be shown or spoken; checking again does not resubmit', async ({
    page
}) => {
    const host = await open(page);
    await page.route(
        '**/v2/turns/*',
        (route) => route.fulfill({ json: { id: 'different', state: 'done', text: 'Wrong turn' } }),
        { times: 1 }
    );
    await start(page);
    host.replies.push({ final: transcript });
    await expect(page.getByText(/Status unknown/)).toBeVisible();
    await expect.poll(() => stopped(page)).toBe(released);
    await expect(page.getByText('Wrong turn')).toHaveCount(0);
    Object.assign(host.turn, { state: 'done', text: 'Correct answer' });
    await button(page, 'Check turn status').click();
    await expect(page.getByText('Correct answer')).toBeVisible();
    expect(host.sends).toHaveLength(1);
    expect(host.speech).toEqual([]);
});

test('recovers a one-second reply stall in order without replaying or restarting', async ({
    page
}) => {
    const host = await open(page);
    const resume = Promise.withResolvers<void>();
    host.pause = resume.promise;
    await button(page, 'Start voice conversation').click();
    await expect.poll(() => host.frames.length).toBeGreaterThan(0);
    await expect
        .poll(() => host.diagnostics.some((e) => e.event === 'audio_backlog'), {
            intervals: [50]
        })
        .toBe(true);
    await page.waitForTimeout(140);
    expect(host.frames).toHaveLength(6);
    resume.resolve();
    await expect.poll(() => host.frames.length).toBeGreaterThan(10);
    expect(host.frames.map((f) => f.seq)).toEqual(host.frames.map((_, i) => i));
    expect(host.stops).toHaveLength(0);
    expect(host.starts).toHaveLength(1);
    expect(host.diagnostics).toContainEqual(expect.objectContaining({ event: 'audio_recovered' }));
    await button(page, 'Stop audio').click();
});

test('Live waits for ready, pipelines slow frames and bounds outstanding work', async ({
    page
}) => {
    const host = await open(page);
    const admit = Promise.withResolvers<void>();
    host.admit = admit.promise;
    host.stall = true;
    await button(page, 'Start voice conversation').click();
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
    await button(page, 'Start voice conversation').click();
    await expect.poll(() => arrived).toBe(true);
    await button(page, 'Settings').click();
    await expect.poll(() => stopped(page)).toEqual(released);
    pending.resolve();
    await expect.poll(() => host.stops).toEqual([{ id: session }]);
    expect(host.frames).toEqual([]);
});

for (const failure of [
    'hidden',
    'revoked',
    'sequence',
    'legacy',
    'interrupt',
    'escape',
    'pagehide',
    'mute'
]) {
    test(`Live stops capture and playback on ${failure}`, async ({ page }) => {
        const host = await open(page);
        await button(page, 'Start voice conversation').click();
        await expect(page.getByText('Mic on · Live')).toBeVisible();
        if (failure === 'hidden') {
            await page.evaluate(() => {
                Object.defineProperty(document, 'hidden', { value: true, configurable: true });
                document.dispatchEvent(new Event('visibilitychange'));
            });
        } else if (failure === 'escape') await page.keyboard.press('Escape');
        else if (failure === 'mute')
            await page.evaluate(() => window.talkMic.track!.dispatchEvent(new Event('mute')));
        else if (failure === 'pagehide')
            await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
        else if (failure === 'interrupt') {
            await page.evaluate(() => window.dispatchEvent(new Event('tars:interrupt')));
        } else {
            host.failure = failure;
        }
        await expect.poll(() => stopped(page)).toEqual(released);
        await expect.poll(() => host.stops.length).toBe(1);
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
    test(`${mode} keeps Classic Talk and cannot open Live`, async ({ page }) => {
        const host = await open(page, mode);
        await expect(
            button(page, mode === 'old app' ? 'Get the current app' : 'Voice settings')
        ).toBeVisible();
        await expect(button(page, 'Start live audio')).toHaveCount(0);
        await classic(page);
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

test('Chat stays the default across tabs and private Talk has no Live setup or diagnostics', async ({
    page
}) => {
    const host = await open(page);
    await button(page, 'Settings').click();
    await page.getByRole('navigation', { name: 'Main' }).getByText('Chat').click();
    await expect(page.getByRole('group', { name: 'Talk mode' })).toHaveCount(0);
    await button(page, 'Start voice conversation').click();
    await expect(page.getByText('Mic on · Live')).toBeVisible();
    await button(page, 'Privacy and scope').click();
    await expect.poll(() => stopped(page)).toEqual(released);
    await page.getByRole('switch', { name: /Private conversation/ }).click();
    const checks = host.checks;
    await expect(button(page, 'Talk')).toBeVisible();
    await expect(button(page, 'Start live audio')).toHaveCount(0);
    await button(page, 'Settings').click();
    await page.getByText('Voice', { exact: true }).first().click();
    await expect(page.getByText('Listening & recognition')).toHaveCount(0);
    await expect(page.getByText('Diagnostics', { exact: true })).toHaveCount(0);
    expect(host.checks).toBe(checks);
    expect(host.starts).toHaveLength(1);
});

test('leaving Talk stops capture, but confirmed work follows the user back without reopening the mic', async ({
    page
}) => {
    const host = await open(page);
    await button(page, 'Start voice conversation').click();
    await expect(page.getByText('Mic on · Live')).toBeVisible();
    host.replies.push({ final: transcript });
    await expect(page.getByText('Running', { exact: true })).toBeVisible();
    await button(page, 'Settings').click();
    await expect.poll(() => stopped(page)).toEqual(released);
    await page.getByRole('navigation', { name: 'Main' }).getByText('Chat').click();
    await button(page, 'Check live work').click();
    await expect(page.getByText('Running', { exact: true })).toBeVisible();
    const before = host.historyReads;
    host.turn.text = 'Nothing scheduled.';
    host.turn.state = 'done';
    await expect(page.getByText('TARS reply')).toBeVisible();
    await expect.poll(() => host.historyReads).toBeGreaterThan(before);
    await expect(page.getByText(host.turn.text)).toBeVisible();
    expect(host.starts).toHaveLength(1);
    expect(host.sends).toHaveLength(1);
    expect(host.speech).toEqual([]);
    expect(host.cancellations).toBe(0);
});

test('chat mic offers Live consent without opening the mic; Classic is always explicit', async ({
    page
}) => {
    const host = await open(page);
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(button(page, 'Start voice conversation')).toBeInViewport();
    await expect(page.getByText(/Mic streams to your host/)).toBeVisible();
    expect(await stopped(page)).toBeUndefined();
    await classic(page);
    await expect(page.getByText('Mic on · Listening')).toBeVisible();
    await button(page, 'End voice').click();
    expect(host.starts).toHaveLength(0);
});

test('Piper is used once when Studio cannot begin, without echo submissions', async ({ page }) => {
    const host = await open(page);
    const fallback: unknown[] = [];
    await page.route('**/v2/studio/stream', (route) => route.fulfill({ status: 503, json: {} }));
    await page.route('**/v2/voice/speak', async (route) => {
        fallback.push(route.request().postDataJSON());
        return route.fulfill({
            contentType: 'audio/wav',
            body: Buffer.from(await wav(new Float32Array(64000), 16000).arrayBuffer())
        });
    });
    await submit(page, host);
    Object.assign(host.turn, { state: 'done', text: 'Piper reply' });
    await expect.poll(() => page.evaluate(() => window.talkMic.frames.length)).toBe(1);
    await expect.poll(() => host.frames.filter((f) => f.muted).length).toBeGreaterThan(3);
    await button(page, 'Interrupt').click();
    await expect(page.getByRole('heading', { name: 'Listening' })).toBeVisible();
    expect(fallback).toEqual([{ text: 'Piper reply' }]);
    expect(host.diagnostics.map((d) => d.event)).toEqual(
        expect.arrayContaining(['playback_fallback', 'playback_cancel_interrupt'])
    );
    expect(host.sends).toHaveLength(1);
    await button(page, 'Stop audio').click();
});

test('muting mid-stream cancels Studio and discards the late chunk, never falling back', async ({
    page
}) => {
    const host = await open(page);
    const packet = Promise.withResolvers<void>();
    let cancels = 0,
        next = 0,
        fallback = 0;
    await page.route('**/v2/studio/stream', (route) =>
        route.fulfill({ json: { id: 'speech', pcm: playback, done: false } })
    );
    await page.route('**/v2/studio/next', async (route) => {
        next++;
        await packet.promise;
        await route.fulfill({ json: { id: 'speech', pcm: playback, done: true } });
    });
    await page.route('**/v2/studio/cancel', (route) => {
        expect(route.request().postDataJSON()).toEqual({ id: 'speech' });
        cancels++;
        return route.fulfill({ json: {} });
    });
    await page.route('**/v2/voice/speak', (route) => {
        fallback++;
        return route.fulfill({ status: 503, json: {} });
    });
    await submit(page, host);
    Object.assign(host.turn, { state: 'done', text: 'Streaming reply' });
    await expect.poll(() => next).toBe(1);
    await button(page, 'Mute replies').click();
    packet.resolve();
    await expect.poll(() => cancels).toBe(1);
    await expect(page.getByRole('heading', { name: 'Listening' })).toBeVisible();
    expect(await page.evaluate(() => window.talkMic.frames)).toHaveLength(1);
    expect(fallback).toBe(0);
    expect(host.sends).toHaveLength(1);
    await button(page, 'Stop audio').click();
});

test('changing to private scope hides pending personal receipts and fences readback after returning', async ({
    page
}) => {
    const host = await open(page);
    await submit(page, host);
    await button(page, 'Privacy and scope').click();
    await page.getByRole('switch', { name: /Private conversation/ }).click();
    await expect(page.getByText('Private conversation · Tap to exit')).toBeVisible();
    await expect(page.getByText(transcript)).toHaveCount(0);
    await expect(button(page, 'Check live work')).toHaveCount(0);
    Object.assign(host.turn, { state: 'done', text: 'Personal response' });
    await button(page, 'Privacy and scope').click();
    await page.getByRole('switch', { name: /Private conversation/ }).click();
    await page.getByRole('button', { name: /Check live work|Last live request/ }).click();
    await expect(page.getByText('Personal response')).toBeVisible();
    await start(page);
    await expect.poll(() => host.starts.length).toBe(2);
    await button(page, 'Stop audio').click();
    expect(host.speech).toEqual([]);
    expect(host.sends).toHaveLength(1);
});

test('web capture requires echo cancellation and never starts a host session without it', async ({
    page
}) => {
    const host = await open(page);
    await page.evaluate(() => {
        MediaStreamTrack.prototype.getSettings = () => ({ echoCancellation: false });
    });
    await button(page, 'Start voice conversation').click();
    await expect(page.getByRole('alert')).toContainText('echo cancellation');
    expect(await stopped(page)).toBe(released);
    expect(host.starts).toEqual([]);
});

test('keyboard users review consent, start explicitly and escape even with reduced motion', async ({
    page
}) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const host = await open(page);
    await button(page, 'Start voice conversation').focus();
    await expect(button(page, 'Start voice conversation')).toHaveAccessibleDescription(
        /Mic streams/
    );
    expect(host.starts).toEqual([]);
    await page.keyboard.press('Enter');
    await expect(page.getByText('Mic on · Live')).toBeVisible();
    await expect(button(page, 'Stop audio')).toBeFocused();
    await expect(page.locator('.realtime-identity img')).toHaveCSS('transform', 'none');
    await page.keyboard.press('Escape');
    await expect.poll(() => stopped(page)).toBe(released);
});

test('a failed turn never reads or displays host failure details', async ({ page }) => {
    const host = await open(page);
    await submit(page, host);
    Object.assign(host.turn, { state: 'failed', text: 'unexpected provider details' });
    await expect(page.getByText('Couldn’t complete this turn.')).toBeVisible();
    await expect(page.getByText('unexpected provider details')).toHaveCount(0);
    expect(host.speech).toEqual([]);
    await button(page, 'Stop audio').click();
});

test('leaving before microphone permission resolves releases the delayed track and never opens a socket', async ({
    page
}) => {
    const host = await open(page);
    await page.evaluate(() => {
        const get = navigator.mediaDevices.getUserMedia;
        navigator.mediaDevices.getUserMedia = async (constraints) => {
            const stream = await get(constraints);
            await new Promise<void>((resolve) =>
                window.addEventListener('grant', () => resolve(), { once: true })
            );
            return stream;
        };
    });
    await button(page, 'Start voice conversation').click();
    await expect.poll(() => stopped(page)).toBe('live');
    await button(page, 'Stop audio').click();
    await page.evaluate(() => window.dispatchEvent(new Event('grant')));
    await expect.poll(() => stopped(page)).toBe(released);
    expect(host.starts).toEqual([]);
    expect(host.tickets).toEqual([]);
});

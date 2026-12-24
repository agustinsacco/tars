import { test, expect, type Page } from '@playwright/test';
import { dayAt } from '../src/dates';
import { wav } from '../src/wav';

const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
const host = { version: 2, host: 'Stark', fingerprint: 'ABCD-4567' };
const session = { deviceId: 'phone', token: 'ephemeral.test', fingerprint: host.fingerprint };
async function boot(page: Page, mode: 'mobile' | 'web' | 'pair' = 'web') {
    const measurements: { id: string; event: string; ms: number }[] = [];
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(
        ({ mode, session }) => {
            if (mode === 'mobile') {
                const bridge: unknown[] = [];
                Object.assign(window, {
                    bridge,
                    __TARS_MOBILE__: true,
                    ReactNativeWebView: {
                        postMessage: (v: string) => {
                            bridge.push(JSON.parse(v));
                        }
                    }
                });
                for (const key of ['localStorage', 'sessionStorage']) {
                    Object.defineProperty(window, key, {
                        get: () => {
                            bridge.push('unexpected storage');
                            throw Error('disabled');
                        }
                    });
                }
            } else if (mode === 'web')
                sessionStorage.setItem('tars.session', JSON.stringify(session));
        },
        { mode, session }
    );
    const inbox = {
        items: [
            {
                id: 'inbox-a',
                kind: 'approval',
                state: 'pending',
                title: 'Review draft',
                detail: 'Approve only this draft.',
                at: '2026-01-02T03:04:05Z'
            }
        ]
    };
    const settings = {
        name: 'Tars',
        tone: 'Dry',
        detail: 'Short',
        quiet: false,
        zone: 'UTC',
        model: 'Local',
        models: ['Local', 'Online'],
        connections: []
    };
    const devices = { devices: [{ id: 'other', name: 'Office browser' }] };
    const memory = {
        memories: [
            {
                id: 'one',
                revision: 7,
                source: 'Owner',
                kind: 'fact',
                value: 'Chocolate',
                scope: 'personal'
            }
        ]
    };
    const browser = { state: 'stopped', title: '', url: '' };
    const tasks: Record<string, unknown>[] = [];
    const day = new Date().toISOString().slice(0, 10);
    const calendar = {
        tasks,
        events: [] as Record<string, unknown>[],
        sources: [] as Record<string, unknown>[],
        from: day + 'T00:00:00Z',
        to: dayAt(day, 30) + 'T00:00:00Z'
    };
    const speech = { reply: 'Received.', samples: 80000, chunks: [] as string[] };
    const messages: Record<string, unknown>[] = [];
    const writes: { path: string; body: Record<string, unknown>; method: string }[] = [];
    let turn = { id: '', state: 'done', text: 'Received.' },
        claims = 0;
    await page.route('**/v2/**', async (route) => {
        const request = route.request(),
            method = request.method(),
            path = new URL(request.url()).pathname.slice(4);
        const auth = request.headers().authorization;
        const json = (json: unknown) => route.fulfill({ json });
        if (request.url().includes(session.token)) errors.push('Leaked bearer');
        if (path === 'hello') return json(host);
        if (path === 'pair/start') {
            if (request.postDataJSON().code !== '12345678') errors.push('Invalid pairing code');
            return json({ id: 'request-id', secret: 'only-in-body' });
        }
        if (path === 'pair/claim') return json(claims++ ? session : { pending: true });
        if (mode === 'mobile' ? !!auth : auth !== `Bearer ${session.token}`)
            errors.push(`Wrong auth: ${path}`);
        if (path === 'realtime/status') return json({ available: false });
        // A read. This host has no live updates.
        if (path === 'events') return route.fulfill({ status: 404, json: {} });
        if (path === 'studio/status') return route.fulfill({ status: 404, json: {} });
        if (path === 'voice/transcribe') {
            const bytes = request.postDataBuffer()!;
            if (
                request.headers()['content-type'] !== 'audio/wav' ||
                bytes.readUInt32LE(24) !== 16000 ||
                bytes.readUInt16LE(22) !== 1 ||
                bytes.readUInt16LE(34) !== 16 ||
                bytes.readUInt32LE(40) !== bytes.length - 44 ||
                bytes.length > 960044 ||
                bytes.length < 6400
            )
                errors.push('Invalid WAV');
            return json({ text: 'Voice question' });
        }
        if (path === 'voice/speak') {
            speech.chunks.push(request.postDataJSON().text);
            const samples = Float32Array.from(
                { length: speech.samples },
                (_, i) => Math.sin(i * 0.17) * 0.03
            );
            return route.fulfill({
                contentType: 'audio/wav',
                body: Buffer.from(await wav(samples, 16000).arrayBuffer())
            });
        }
        if (path === 'diagnostics' && method === 'POST') {
            const sample = request.postDataJSON();
            measurements.push(sample);
            return json({ ok: true });
        }
        if (method !== 'GET') {
            const body = request.postDataJSON();
            writes.push({ path, method, body });
            if (path === 'turns') {
                turn = {
                    id: body.id,
                    text: speech.reply,
                    state: body.text === 'wait' ? 'running' : 'done'
                };
                if (!body.private)
                    messages.push(
                        {
                            role: 'user',
                            id: body.id + '.user',
                            text: body.text,
                            at: new Date().toISOString()
                        },
                        {
                            role: 'assistant',
                            id: body.id + '.assistant',
                            text: turn.text,
                            at: new Date().toISOString()
                        }
                    );
                return json({ id: body.id, state: 'queued' });
            }
            if (path.endsWith('/cancel')) turn.state = 'cancelled';
            if (path === 'settings') Object.assign(settings, body);
            if (path === 'calendar')
                tasks.push({ ...body, id: 'new', enabled: true, nextRun: body.schedule });
            if (path === 'calendar/new') Object.assign(tasks[0], body);
            if (path === 'memory/one') Object.assign(memory.memories[0], body);
            if (path === 'devices/other') devices.devices = [];
            if (path === 'browser') {
                browser.state = (
                    {
                        start: 'running',
                        pause: 'paused',
                        resume: 'running',
                        stop: 'stopped'
                    } as Record<string, string>
                )[body.action];
            }
            if (path === 'inbox/inbox-a') inbox.items[0].state = 'approved';
            return json({});
        }
        if (path.startsWith('turns/')) return json(turn);
        if (path === 'activity') return json({ available: true, workers: [] });
        if (path === 'memory/one') return json({ versions: [memory.memories[0]] });
        return json(
            (
                {
                    settings,
                    devices,
                    memory,
                    browser,
                    history: { messages },
                    inbox,
                    calendar
                } as Record<string, unknown>
            )[path]
        );
    });
    await page.goto('/');
    return { inbox, writes, errors, calendar, day, speech, measurements };
}

test('host approval, tab-only bearer, message, cancellation and private transcript isolation', async ({
    page
}) => {
    const { writes, errors } = await boot(page, 'pair');
    await expect(page.getByText(host.fingerprint)).toBeVisible();
    await page.getByLabel('Pairing code').fill('1234-5678');
    await page.getByText('Fingerprint matches').click();
    await expect(page.getByText(/request-id/)).toBeVisible();
    const field = page.getByLabel('Message Tars');
    await field.fill('hello');
    await field.press('Enter');
    await expect(page.getByText('Received.')).toBeVisible();
    await field.fill('wait');
    await field.press('Enter');
    await button(page, 'Cancel work').click();
    await expect(page.getByText('Turn cancelled.')).toBeVisible();
    await button(page, 'Privacy and scope').click();
    await page.getByRole('switch').click();
    await field.fill('keep private');
    await field.press('Enter');
    await expect(page.getByText('keep private')).toBeVisible();
    await expect(page.getByText('hello')).toHaveCount(0);
    expect(writes.at(-1)?.body.private).toBe(true);
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(session.token);
    await page.reload();
    await expect(field).toBeVisible();
    await expect(page.getByText('keep private')).toHaveCount(0);
    expect(errors).toEqual([]);
});

test('Activity shows timing, cache reuse and verified tool counts for the last personal response', async ({
    page
}) => {
    await boot(page);
    await page.route('**/v2/turns/*', (route) =>
        route.fulfill({
            json: {
                id: route.request().url().split('/').at(-1),
                state: 'done',
                text: 'Received.',
                metrics: {
                    mode: 'text',
                    elapsedMs: 620,
                    firstTextMs: 405,
                    inputTokens: 10000,
                    cachedTokens: 9910,
                    outputTokens: 25,
                    toolCalls: 2
                }
            }
        })
    );
    await page.getByLabel('Message Tars').fill('Check my schedule');
    await page.getByLabel('Message Tars').press('Enter');
    await expect(page.getByText('Received.')).toBeVisible();
    await button(page, 'Settings').click();
    await page.getByRole('button', { name: 'Activity Conversation and inbox records' }).click();
    await expect(page.getByText(/0.62 s in Core · 2 tool calls/)).toBeVisible();
    await expect(page.getByText('99% of input reported cached')).toBeVisible();
    const id = '621235c8-8f73-402e-b412-5f897c2a0374';
    let rating: number | undefined;
    await page.route('**/v2/diagnostics', (route) => {
        const body = route.request().postDataJSON();
        if (body?.event === 'quality') rating = body.rating;
        return route.fulfill({
            json: {
                events: [
                    { id, at: Date.now(), event: 'done', source: 'gateway', ms: 660 },
                    { id, at: Date.now(), event: 'playback_native', source: 'device' },
                    { id, at: Date.now(), event: 'playback_cancel_overlap', source: 'device' },
                    {
                        id,
                        at: Date.now(),
                        event: 'usage',
                        source: 'core',
                        ms: 620,
                        firstTextMs: 405,
                        inputTokens: 10000,
                        cachedTokens: 9910,
                        outputTokens: 25,
                        toolCalls: 2
                    }
                ]
            }
        });
    });
    await page.getByRole('button', { name: /Diagnostics Core and Companion/ }).click();
    await expect(page.getByText(/9910 cached/)).toBeVisible();
    await page.getByRole('button', { name: 'Create timing report' }).click();
    const report = await page.getByLabel('Timing report').inputValue();
    expect(JSON.parse(report).summary).toMatchObject({
        playback_native: { events: 1 },
        playback_cancel_overlap: { events: 1 }
    });
    expect(report).not.toContain(id);
    await page.getByRole('searchbox').fill('usage');
    await page.getByRole('button', { name: 'Trace ' + id }).click();
    await page.getByRole('button', { name: 'Rate 4 of 5' }).click();
    await expect(page.getByText('Rating recorded.')).toBeVisible();
    expect(rating).toBe(4);
});

test('web and phone navigation, revision-bound memory change, settings and device revocation', async ({
    page
}) => {
    const { errors, writes } = await boot(page);
    for (const width of [360, 720, 1080]) {
        await page.setViewportSize({ width, height: 780 });
        await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    }
    await page.getByText('Review & edit').click();
    await page.getByText('Chocolate').click();
    await page.getByLabel('New wording').fill('Vanilla');
    await button(page, 'Save correction').click();
    await expect(page.getByText('Vanilla')).toBeVisible();
    expect(writes.at(-1)?.body).toEqual({ value: 'Vanilla', revision: 7 });
    await button(page, 'Close').click();
    await button(page, 'Settings').click();
    await page.getByRole('button', { name: /^Assistant .*Name, personality/ }).click();
    await page.getByLabel('Assistant name').fill('invalid!');
    await expect(button(page, 'Save settings')).toBeDisabled();
    await page.getByLabel('Assistant name').fill('Augie');
    await button(page, 'Save settings').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(writes.at(-1)?.body).toMatchObject({ name: 'Augie' });
    await page.getByText('Advanced', { exact: true }).click();
    await page.getByText('Models & plans').click();
    await expect(page.getByRole('dialog').getByText('Local')).toBeVisible();
    await expect(page.getByRole('combobox')).toHaveCount(0);
    await expect(button(page, 'Save settings')).toHaveCount(0);
    await button(page, 'Close').click();
    await page.getByText('Stark & devices').click();
    await page.getByText('Office browser').click();
    await button(page, 'Revoke device').click();
    await expect(page.getByText('Office browser')).toHaveCount(0);
    expect(writes.at(-1)?.method).toBe('DELETE');
    expect(errors).toEqual([]);
});

test('calendar reminder, pause, agent, stale review and browser handoff', async ({ page }) => {
    const { writes, inbox, errors } = await boot(page);
    await button(page, 'Calendar').click();
    await button(page, 'Add event').click();
    await page.getByLabel('Title', { exact: true }).fill('Call');
    await page.locator('input[type=datetime-local]').fill('2036-01-02T09:30');
    await button(page, 'Save schedule').click();
    await page.getByRole('main').getByText('Call', { exact: true }).click();
    expect(writes[0].body).toMatchObject({
        title: 'Call',
        kind: 'reminder',
        mode: 'notify',
        prompt: 'Call'
    });
    await button(page, 'Pause').click();
    await expect(page.getByText(/Paused ·/)).toBeVisible();
    await button(page, 'Add event').click();
    await page.getByLabel('Title', { exact: true }).fill('Work');
    await page.getByLabel('Kind').selectOption('agent');
    await page.getByLabel('Agent instruction').fill('Review jobs');
    await page.getByLabel('Repeat').selectOption('Daily');
    await page.getByLabel('Delivery').selectOption('digest');
    await button(page, 'Save schedule').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(writes.at(-1)?.body).toMatchObject({
        kind: 'agent',
        mode: 'digest',
        schedule: '30 9 * * *'
    });
    await page.getByRole('navigation').getByText('Inbox').click();
    await page.getByRole('main').getByText('Review draft').click();
    await button(page, 'Review & approve once').click();
    inbox.items[0].detail = 'Changed';
    await button(page, 'Confirm approval').click();
    await expect(page.getByText(/This item changed/)).toBeVisible();
    expect(writes.some((w) => w.path.includes('inbox'))).toBe(false);
    await button(page, 'Close').click();
    await page.getByRole('main').getByText('Review draft').click();
    await button(page, 'Review & approve once').click();
    await button(page, 'Confirm approval').click();
    await expect(page.getByText(/approved ·/)).toBeVisible();
    await button(page, 'Settings').click();
    await page.getByText('Browser & computer').click();
    await page.getByLabel('Permitted site').fill('https://example.invalid');
    await button(page, 'Start browser').click();
    await button(page, 'Pause for handoff').click();
    await button(page, 'Resume').click();
    await button(page, 'Stop browser session').click();
    await expect(button(page, 'Start browser')).toBeVisible();
    expect(errors).toEqual([]);
});

async function classic(page: Page, hold = false) {
    await button(page, 'Settings').click();
    await page.getByText('Advanced', { exact: true }).click();
    await page.getByText('Classic fallback').click();
    const mark = button(page, 'Start Classic voice');
    if (hold) await mark.hover();
    else await mark.click();
}
async function syntheticMic(page: Page, initialGain = 1) {
    await page.addInitScript((initialGain) => {
        const tracks: MediaStreamTrack[] = [];
        Object.assign(window, { tracks });
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
            value: async () => {
                const ctx = new AudioContext(),
                    source = ctx.createOscillator(),
                    gain = ctx.createGain(),
                    output = ctx.createMediaStreamDestination();
                gain.gain.value = initialGain;
                Object.assign(window, {
                    pulse: (level: number, seconds: number) => {
                        gain.gain.setValueAtTime(level, ctx.currentTime);
                        gain.gain.setValueAtTime(0, ctx.currentTime + seconds);
                    }
                });
                source.connect(gain).connect(output);
                source.start();
                tracks.push(...output.stream.getTracks());
                return output.stream;
            }
        });
    }, initialGain);
}

function pulse(page: Page, level = 0.5, duration = 0.35) {
    return page.evaluate(
        ([level, duration]) => (window as any).pulse(level, duration),
        [level, duration]
    );
}
function tracks(page: Page) {
    return page.evaluate(() =>
        ((window as any).tracks as MediaStreamTrack[]).map((t) =>
            t.readyState === 'ended' ? 'ended' : t.enabled ? 'on' : 'off'
        )
    );
}

for (const scenario of ['failed start', 'slow start', 'complete', 'partial', 'barge-in']) {
    test(`studio dialogue: ${scenario} uses Piper only before streamed playback`, async ({
        page
    }) => {
        await syntheticMic(page);
        const mobile = scenario === 'barge-in';
        const fallback = scenario === 'failed start' || scenario === 'slow start';
        if (scenario === 'slow start')
            await page.addInitScript(() => {
                const timeout = AbortSignal.timeout.bind(AbortSignal);
                AbortSignal.timeout = (ms) => timeout(ms === 22000 ? 150 : ms);
            });
        if (!mobile)
            await page.addInitScript(() => localStorage.setItem('tars.audio', '{"barge":false}'));
        const { errors, speech } = await boot(page, mobile ? 'mobile' : 'web');
        speech.samples = 4000;
        const requests: string[] = [];
        const id = 'voice-stream';
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => (release = resolve));
        await page.route('**/v2/studio/**', async (route) => {
            const request = route.request();
            const op = request.url().split('/').at(-1)!;
            requests.push(op);
            expect(request.headers().authorization).toBe(
                mobile ? undefined : `Bearer ${session.token}`
            );
            if (op === 'status') return route.fulfill({ json: { streaming: true } });
            expect(request.method()).toBe('POST');
            expect(request.postDataJSON()).toEqual(
                op === 'stream' ? { text: speech.reply } : { id }
            );
            if (op === 'stream' && scenario === 'slow start') {
                await blocked;
                return route.abort();
            }
            if (op === 'stream' && scenario !== 'failed start')
                return route.fulfill({
                    json: { id, pcm: Buffer.alloc(12000).toString('base64'), done: false }
                });
            if (op === 'cancel' || scenario === 'complete')
                return route.fulfill({ json: { id, pcm: '', done: true } });
            if (op === 'next' && mobile) await blocked;
            return route.fulfill({ status: 503, json: { error: 'Speech unavailable' } });
        });
        await classic(page);
        await expect(page.getByText('Listening', { exact: true })).toBeVisible();
        await page.waitForTimeout(500);
        await button(page, 'Finish speaking').last().click();
        if (fallback || scenario === 'complete') {
            await expect(page.getByText('Mic on · Listening')).toBeVisible();
            expect(await tracks(page)).toEqual(['on']);
            release();
            expect(requests).toEqual(
                fallback ? ['status', 'stream'] : ['status', 'stream', 'next']
            );
            expect(speech.chunks).toEqual(fallback ? [speech.reply] : []);
        } else {
            await expect.poll(() => requests).toEqual(['status', 'stream', 'next', 'cancel']);
            release();
            await expect(
                page.getByText(mobile ? 'Mic on · Listening' : 'Mic off · Voice unavailable')
            ).toBeVisible();
            expect(speech.chunks).toEqual([]);
        }
        await button(page, 'End voice').click();
        expect(errors).toEqual([]);
    });
}

test('mobile native auth, real worklet capture, editable dictation, speech and barge-in', async ({
    page
}) => {
    await syntheticMic(page);
    const { writes, errors } = await boot(page, 'mobile');
    await button(page, 'Quick actions').click();
    await page.getByText('Dictate a message').click();
    await expect(page.getByText('Listening', { exact: true })).toBeVisible();
    await page.waitForTimeout(500);
    await button(page, 'Finish speaking').last().click();
    await expect(page.getByLabel('Message Tars')).toHaveValue('Voice question');
    expect(writes).toEqual([]);
    await page.getByLabel('Message Tars').fill('');
    await classic(page);
    await expect(page.getByText('Listening', { exact: true })).toBeVisible();
    await page.waitForTimeout(500);
    await button(page, 'Finish speaking').last().click();
    await expect(page.getByText('Listening', { exact: true })).toBeVisible();
    expect(writes.at(-1)?.body.text).toBe('Voice question');
    expect(writes.at(-1)?.body.voice).toEqual({ transcript: 'Voice question', instructions: '' });
    await button(page, 'End voice').click();
    const bridge = await page.evaluate(() => (window as any).bridge);
    await expect(page.locator('link[rel=manifest]')).toHaveCount(0);
    expect(bridge).toContainEqual({ type: 'haptic' });
    expect(bridge).not.toContain('unexpected storage');
    expect(bridge.filter((e: any) => e.type === 'audio').map((e: any) => e.active)).toEqual([
        true,
        false,
        true,
        false
    ]);
    expect(
        await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)
    ).toBe(0);
    expect(await tracks(page)).toEqual(['ended', 'ended']);
    expect(errors).toEqual([]);
});

test('notifications are dismiss-only and a 401 forgets this tab', async ({ page }) => {
    const { inbox, errors } = await boot(page);
    inbox.items[0].kind = 'notice';
    await page.reload();
    await page.getByRole('navigation').getByText('Inbox').click();
    await page.getByRole('main').getByText('Review draft').click();
    await expect(button(page, 'Dismiss')).toBeVisible();
    await expect(button(page, 'Review & approve once')).toHaveCount(0);
    await button(page, 'Close').click();
    await page.route('**/v2/devices', (r) =>
        r.fulfill({ status: 401, json: { error: 'Revoked' } })
    );
    await button(page, 'Stark').click();
    await expect(page.getByLabel('Pairing code')).toBeVisible();
    expect(await page.evaluate(() => sessionStorage.getItem('tars.session'))).toBeNull();
    expect(errors).toEqual([]);
});

test('delayed microphone permission after end cannot re-open capture', async ({ page }) => {
    await page.addInitScript(() => {
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
            value: () =>
                new Promise<MediaStream>((resolve) => {
                    const stream = new MediaStream();
                    Object.defineProperty(stream, 'getTracks', {
                        value: () => [
                            {
                                stop: () => {
                                    document.title = 'Released';
                                }
                            }
                        ]
                    });
                    Object.assign(window, { permit: () => resolve(stream) });
                })
        });
    });
    const { errors, writes } = await boot(page);
    await classic(page);
    await page.waitForFunction(() => !!(window as any).permit);
    await button(page, 'End voice').click();
    await page.evaluate(() => (window as any).permit());
    await expect(page).toHaveTitle('Released');
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
});

test('a lost admission receipt is checked by turn ID, never resubmitted', async ({ page }) => {
    const { errors } = await boot(page);
    let admissions = 0,
        id = '';
    await page.route('**/v2/turns', (route) => {
        admissions++;
        id = route.request().postDataJSON().id;
        return route.abort();
    });
    await page.route('**/v2/turns/*', (route) => {
        expect(
            route
                .request()
                .url()
                .endsWith('/' + id)
        ).toBe(true);
        return route.fulfill({ json: { id, state: 'done', text: 'Recovered answer' } });
    });
    await page.getByLabel('Message Tars').fill('question');
    await button(page, 'Send message').click();
    await page.getByText(/Tap to reconnect/).click();
    await expect(page.getByText('Recovered answer')).toBeVisible();
    expect(admissions).toBe(1);
    expect(errors).toEqual([]);
});

test('connected agenda mixes local runs and read-only events, without claiming complete coverage', async ({
    page
}) => {
    const { day, calendar, writes, errors } = await boot(page);
    calendar.tasks.push({
        id: 'local',
        kind: 'reminder',
        title: 'Call',
        enabled: true,
        mode: 'notify',
        nextRun: day + 'T10:00:00Z'
    });
    calendar.sources.push(
        {
            provider: 'google',
            accountId: 'g',
            name: 'Google Workspace',
            operations: ['calendar'],
            status: 'ready',
            complete: false,
            lastReadAt: day + 'T09:00:00Z'
        },
        {
            provider: 'microsoft',
            accountId: 'm',
            name: 'Outlook',
            operations: ['calendar'],
            status: 'expired',
            complete: false,
            detail: 'Reconnect on the host.'
        }
    );
    calendar.events.push(
        {
            provider: 'google',
            accountId: 'g',
            id: 'local',
            title: 'Review',
            start: day + 'T13:30:00+02:00',
            end: day + 'T14:30:00+02:00',
            allDay: false,
            sourceTimeZone: 'Europe/Paris'
        },
        {
            provider: 'google',
            accountId: 'g',
            id: 'day',
            title: 'Holiday',
            start: day,
            end: dayAt(day, 1),
            allDay: true
        }
    );
    await page.reload();
    await button(page, 'Calendar').click();
    await expect(page.locator('.event h3')).toHaveText(['Holiday', 'Call', 'Review']);
    await expect(page.getByText(/Incomplete results/)).toContainText(
        'Google Workspace (partial), Outlook (expired)'
    );
    await page.getByText('Connected calendars · Read only').click();
    await expect(page.getByText(/Last read/)).toContainText('09:00');
    await expect(page.getByText('Reconnect on the host.')).toBeVisible();
    await page.locator('.event').filter({ hasText: 'Review' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(day + ' 11:30');
    await expect(dialog).toContainText('Europe/Paris');
    await expect(dialog).toContainText('Read only');
    await expect(dialog.getByRole('button')).toHaveCount(1);
    await button(page, 'Close').click();
    await button(page, 'All tasks').click();
    await expect(page.locator('.event h3')).toHaveText(['Call']);
    await button(page, 'Agenda').click();
    await button(page, 'Previous period').click();
    await expect(page.getByText(/Outside the connected calendar window/)).toBeVisible();
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
});

test('native audio focus interruption releases capture, stops playback and fences subsequent chunks', async ({
    page
}) => {
    await syntheticMic(page);
    const { speech, errors } = await boot(page, 'mobile');
    speech.reply = 'One sentence. '.repeat(48).trim();
    speech.samples = 16000;
    const interrupt = () => page.evaluate(() => window.dispatchEvent(new Event('tars:interrupt')));
    await classic(page);
    await expect(page.getByText('Listening', { exact: true })).toBeVisible();
    await interrupt();
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await button(page, 'Settings').click();
    await page.getByRole('button', { name: /^Voice Voice Studio/ }).click();
    await page.getByText('Interrupt by speaking').click();
    await page.keyboard.press('Escape');
    await classic(page);
    await expect(page.getByText('Listening', { exact: true })).toBeVisible();
    await page.waitForTimeout(500);
    await button(page, 'Finish speaking').last().click();
    await expect.poll(() => speech.chunks.length, { intervals: [50] }).toBe(2);
    await expect(page.getByText('Mic off · Speaking')).toBeVisible();
    await interrupt();
    await expect(page.getByLabel('Message Tars')).toBeVisible();
    await page.waitForTimeout(1100);
    expect(speech.chunks).toHaveLength(2);
    expect(speech.chunks.every((s) => s.length && s.length <= 240)).toBe(true);
    const bridge = await page.evaluate(() => (window as any).bridge);
    expect(bridge).not.toContain('unexpected storage');
    expect(bridge.filter((e: any) => e.type === 'audio').map((e: any) => e.active)).toEqual([
        true,
        false,
        true,
        false
    ]);
    expect(await tracks(page)).toEqual(['ended', 'ended']);
    expect(errors).toEqual([]);
});

test('PWA manifest and prompt use local icons; updates, revocation and offline launch never replay private data', async ({
    page,
    context
}) => {
    const { errors } = await boot(page);
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    const client = await context.newCDPSession(page);
    const manifest = await client.send('Page.getAppManifest');
    expect(manifest.errors).toEqual([]);
    expect(JSON.parse(manifest.data!)).toMatchObject({
        id: '/',
        start_url: '/',
        scope: '/',
        display: 'standalone'
    });
    const icons = await page.evaluate(async () => {
        const manifest = await (await fetch('/manifest.webmanifest')).json();
        return Promise.all(
            manifest.icons.map(async (icon: { src: string; purpose?: string }) => {
                const image = new Image();
                image.src = icon.src;
                await image.decode();
                return [
                    new URL(image.src).origin === location.origin,
                    image.naturalWidth,
                    image.naturalHeight,
                    icon.purpose || 'any'
                ];
            })
        );
    });
    expect(icons).toEqual([
        [true, 192, 192, 'any'],
        [true, 512, 512, 'any'],
        [true, 512, 512, 'maskable']
    ]);
    const registration = await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready;
        return [registration.updateViaCache, registration.active?.scriptURL];
    });
    expect(registration).toEqual(['none', new URL('/sw.js', page.url()).href]);
    await page.reload();
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await page.evaluate(() => {
        const offer = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
            prompt: async () => {
                document.title = 'Install requested';
            }
        });
        window.dispatchEvent(offer);
    });
    await button(page, 'Settings').click();
    await button(page, 'Install Tars').click();
    await expect(page).toHaveTitle('Install requested');
    await expect(button(page, 'Install Tars')).toHaveCount(0);
    await page.route('**/v2/devices', (route) =>
        route.fulfill({ status: 401, json: { error: 'Revoked' } })
    );
    await button(page, 'Stark').click();
    await expect(page.getByLabel('Pairing code')).toBeVisible();
    expect(await page.evaluate(() => sessionStorage.getItem('tars.session'))).toBeNull();
    expect(await page.evaluate(() => caches.keys())).toEqual([]);
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByText('Tars is offline')).toBeVisible();
    await expect(page.locator('body')).not.toContainText('Stark');
    expect(errors).toEqual([]);
});

test('hands-free dialogue sends two distinct utterances with one mic grant, no tap or idle uploads', async ({
    page
}) => {
    await syntheticMic(page, 0);
    await page.addInitScript(() => localStorage.setItem('tars.audio', '{"barge":false}'));
    const { speech, writes, errors, measurements } = await boot(page);
    speech.samples = 16000;
    const recordings: Buffer[] = [];
    await page.route('**/v2/voice/transcribe', async (route) => {
        recordings.push(route.request().postDataBuffer()!);
        await route.fulfill({ json: { text: `Question ${recordings.length}` } });
    });
    await classic(page);
    for (const turn of [1, 2]) {
        await expect(page.getByText('Mic on · Listening')).toBeVisible();
        expect(await tracks(page)).toEqual(['on']);
        await page.waitForTimeout(800);
        expect(recordings).toHaveLength(turn - 1);
        await pulse(page);
        await expect(page.getByText('Mic off · Speaking')).toBeVisible();
        expect(await tracks(page)).toEqual(['off']);
        expect(speech.chunks).toHaveLength(turn);
        expect(recordings).toHaveLength(turn);
        // Only a short pre-roll, the utterance and the end pause, not the whole wait.
        const pcm = recordings[turn - 1].subarray(44);
        expect(pcm.length).toBeLessThan(1.3 * 32000);
        expect(pcm.length).toBeGreaterThan(0.8 * 32000);
        expect(writes.at(-1)?.body.text).toBe(`Question ${turn}`);
    }
    await expect(page.getByText('Mic on · Listening')).toBeVisible();
    await button(page, 'End voice').click();
    expect(await tracks(page)).toEqual(['ended']);
    expect(writes).toHaveLength(2);
    await expect.poll(() => measurements.length).toBe(6);
    for (const { body } of writes) {
        const samples = measurements.filter((sample) => sample.id === body.id);
        expect(samples.map((sample) => sample.event).sort()).toEqual([
            'reply',
            'speech',
            'transcription'
        ]);
        for (const sample of samples) {
            expect(Object.keys(sample).sort()).toEqual(['event', 'id', 'ms']);
            expect(sample.ms).toBeGreaterThanOrEqual(0);
        }
    }
    await button(page, 'Settings').click();
    await page.getByRole('button', { name: 'Activity Conversation and inbox records' }).click();
    await expect(page.getByText(/s from sending audio to playback/)).toBeVisible();
    await expect(
        page.getByText(/Transcription \d+ ms · Reply \d+ ms · Speech startup/)
    ).toBeVisible();
    expect(errors).toEqual([]);
});

test('playback rejects quiet echo; an interruption retains the start and endpoints without a tap', async ({
    page
}) => {
    await syntheticMic(page, 0);
    const { speech, writes, errors } = await boot(page);
    speech.samples = 64000;
    await classic(page);
    await expect(page.getByText('Mic on · Listening')).toBeVisible();
    await pulse(page);
    await expect(page.getByText('Mic on · Speaking')).toBeVisible();
    await pulse(page, 0.03);
    await page.waitForTimeout(600);
    await expect(page.getByText('Mic on · Speaking')).toBeVisible();
    await pulse(page, 0.5, 0.24);
    await expect(page.getByText('Mic on · Listening')).toBeVisible();
    await expect.poll(() => speech.chunks.length, { timeout: 2500 }).toBe(2);
    expect(writes).toHaveLength(2);
    expect(await tracks(page)).toEqual(['on']);
    await button(page, 'Mute microphone').click();
    await expect(page.getByText('Mic off · Microphone off')).toBeVisible();
    expect(await tracks(page)).toEqual(['ended']);
    expect(errors).toEqual([]);
});

for (const action of ['End voice', 'Cancel work', 'hidden', 'revoked']) {
    test(`${action} during work fences a late voice reply`, async ({ page }) => {
        await syntheticMic(page, 0);
        const { speech, writes, errors } = await boot(page);
        speech.reply = 'Late answer';
        let ready = false;
        await page.route('**/v2/turns/*', async (route) => {
            const id = route.request().url().split('/').at(-1);
            await route.fulfill({
                json: { id, state: ready ? 'done' : 'running', text: speech.reply }
            });
        });
        await classic(page);
        await expect(page.getByText('Mic on · Listening')).toBeVisible();
        await pulse(page);
        await expect(page.getByText('Mic off · TARS Core')).toBeVisible();
        expect(await tracks(page)).toEqual(['off']);
        if (action === 'hidden') {
            await page.evaluate(() => {
                Object.defineProperty(document, 'hidden', { configurable: true, value: true });
                document.dispatchEvent(new Event('visibilitychange'));
                Reflect.deleteProperty(document, 'hidden');
                document.dispatchEvent(new Event('visibilitychange'));
            });
        } else if (action === 'revoked') {
            await page.evaluate(() => (window as any).tracks[0].dispatchEvent(new Event('ended')));
            await expect(page.getByText('Mic off · Voice unavailable')).toBeVisible();
        } else await button(page, action).last().click();
        await expect.poll(() => tracks(page)).toEqual(['ended']);
        ready = true;
        if (action === 'revoked') await button(page, 'End voice').click();
        await expect(button(page, 'Cancel work')).toHaveCount(0);
        await expect(page.getByText(speech.reply)).toBeVisible();
        expect(writes.filter((w) => w.path.endsWith('/cancel'))).toHaveLength(
            action === 'Cancel work' ? 1 : 0
        );
        expect(speech.chunks).toHaveLength(0);
        expect(await tracks(page)).toEqual(['ended']);
        expect(errors).toEqual([]);
    });
}

test('hold to talk waits for release, then closes the mic after one reply', async ({ page }) => {
    await syntheticMic(page, 0);
    const { speech, writes, errors } = await boot(page);
    speech.samples = 4000;
    await classic(page, true);
    await page.mouse.down();
    await expect(page.getByText('Mic on · Listening')).toBeVisible();
    await pulse(page);
    await page.waitForTimeout(1050);
    expect(writes).toHaveLength(0);
    await page.mouse.up();
    await expect(page.getByText('Mic off · Reply')).toBeVisible();
    expect(await tracks(page)).toEqual(['ended']);
    expect(writes).toHaveLength(1);
    expect(errors).toEqual([]);
});

test('manual interrupt cancels pending speech and reuses the live track without a late restart', async ({
    page
}) => {
    await syntheticMic(page, 0);
    const { errors } = await boot(page);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    let requested = 0;
    await page.route('**/v2/voice/speak', async (route) => {
        requested++;
        await blocked;
        await route.fulfill({ status: 503, json: { error: 'Late failure' } });
    });
    await classic(page);
    await expect(page.getByText('Mic on · Listening')).toBeVisible();
    await pulse(page);
    await expect.poll(() => requested).toBe(1);
    expect(await tracks(page)).toEqual(['off']);
    const cancelled = page.waitForEvent('requestfailed', (request) =>
        request.url().endsWith('/voice/speak')
    );
    await button(page, 'Interrupt').last().click();
    release();
    await cancelled;
    await expect(page.getByText('Mic on · Listening')).toBeVisible();
    expect(await tracks(page)).toEqual(['on']);
    await button(page, 'End voice').click();
    expect(await tracks(page)).toEqual(['ended']);
    expect(errors).toEqual([]);
});

test('a revoked session at stream startup closes the mic without fallback', async ({ page }) => {
    await syntheticMic(page, 0);
    const { speech, errors } = await boot(page);
    await page.route('**/v2/studio/status', (route) =>
        route.fulfill({ json: { streaming: true } })
    );
    await page.route('**/v2/studio/stream', (route) =>
        route.fulfill({ status: 401, json: { error: 'Revoked' } })
    );
    await classic(page);
    await expect(page.getByText('Mic on · Listening')).toBeVisible();
    await pulse(page);
    await expect(page.getByLabel('Pairing code')).toBeVisible();
    expect(await tracks(page)).toEqual(['ended']);
    expect(speech.chunks).toEqual([]);
    expect(errors).toEqual([]);
});

test('connected mobile chat does not require a screenshot permission prompt', async ({ page }) => {
    await page.addInitScript(() => Object.assign(window, { __tarsDuplex: {} }));
    await boot(page, 'mobile');
    await button(page, 'Settings').click();
    const option = page.getByRole('button', { name: /Screenshot settings/ });
    await expect(option).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).bridge)).not.toContainEqual({
        type: 'screenshots'
    });
});

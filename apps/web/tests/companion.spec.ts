import { test, expect, type Page } from '@playwright/test';
import { wav } from '../src/wav';

const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
const host = { version: 2, host: 'Stark', fingerprint: 'ABCD-4567' };
const session = { deviceId: 'phone', token: 'ephemeral.test', fingerprint: host.fingerprint };
async function boot(page: Page, mode: 'mobile' | 'web' | 'pair' = 'web') {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(
        ({ mode, session }) => {
            if (mode === 'mobile') {
                Object.assign(window, {
                    __TARS_MOBILE__: true,
                    ReactNativeWebView: {
                        postMessage: (v: string) => {
                            document.title = JSON.parse(v).type;
                        }
                    }
                });
            } else if (mode === 'web') sessionStorage.setItem('tars.session', JSON.stringify(session));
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
            { id: 'one', revision: 7, source: 'Owner', kind: 'fact', value: 'Chocolate', scope: 'personal' }
        ]
    };
    const browser = { state: 'stopped', title: '', url: '' };
    const tasks: Record<string, unknown>[] = [];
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
        if (path === 'pair/start') return json({ id: 'request-id', secret: 'only-in-body' });
        if (path === 'pair/claim') return json(claims++ ? session : { pending: true });
        if (mode === 'mobile' ? !!auth : auth !== `Bearer ${session.token}`)
            errors.push(`Wrong auth: ${path}`);
        if (path === 'voice/transcribe') {
            const bytes = request.postDataBuffer()!;
            if (
                request.headers()['content-type'] !== 'audio/wav' ||
                bytes.readUInt32LE(24) !== 16000 ||
                bytes.readUInt16LE(22) !== 1 ||
                bytes.length < 6400
            )
                errors.push('Invalid WAV');
            return json({ text: 'Voice question' });
        }
        if (path === 'voice/speak') {
            const samples = Float32Array.from({ length: 80000 }, (_, i) => Math.sin(i * 0.17) * 0.03);
            return route.fulfill({
                contentType: 'audio/wav',
                body: Buffer.from(await wav(samples, 16000).arrayBuffer())
            });
        }
        if (method !== 'GET') {
            const body = request.postDataJSON();
            writes.push({ path, method, body });
            if (path === 'turns') {
                turn = { id: body.id, text: 'Received.', state: body.text === 'wait' ? 'running' : 'done' };
                if (!body.private)
                    messages.push(
                        { role: 'user', id: 'u' + body.id, text: body.text, at: new Date().toISOString() },
                        { role: 'assistant', id: body.id, text: turn.text, at: new Date().toISOString() }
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
                    { start: 'running', pause: 'paused', resume: 'running', stop: 'stopped' } as Record<
                        string,
                        string
                    >
                )[body.action];
            }
            if (path === 'inbox/inbox-a') inbox.items[0].state = 'approved';
            return json({});
        }
        if (path.startsWith('turns/')) return json(turn);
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
                    calendar: { tasks }
                } as Record<string, unknown>
            )[path]
        );
    });
    await page.goto('/');
    return { inbox, writes, errors };
}

test('host approval, tab-only bearer, message, cancellation and private transcript isolation', async ({
    page
}) => {
    const { writes, errors } = await boot(page, 'pair');
    await expect(page.getByText(host.fingerprint)).toBeVisible();
    await page.getByLabel('Pairing code').fill('12345678');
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

test('web and phone navigation, revision-bound memory change, settings and device revocation', async ({
    page
}) => {
    const { errors, writes } = await boot(page);
    for (const width of [360, 720, 1080]) {
        await page.setViewportSize({ width, height: 780 });
        await expect(page.getByText('Tap to talk')).toBeVisible();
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
    await page.getByText('Dry humor', { exact: false }).click();
    await page.getByLabel('Assistant name').fill('Augie');
    await button(page, 'Save settings').click();
    await expect(page.getByText('Augie')).toBeVisible();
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
    expect(writes[0].body).toMatchObject({ title: 'Call', kind: 'reminder', mode: 'notify', prompt: 'Call' });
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
    expect(writes.at(-1)?.body).toMatchObject({ kind: 'agent', mode: 'digest', schedule: '30 9 * * *' });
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

test('mobile native auth, real worklet capture, editable dictation, speech and barge-in', async ({
    page
}) => {
    await page.addInitScript(() => {
        const tracks: MediaStreamTrack[] = [];
        Object.assign(window, { tracks });
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
            value: async () => {
                const ctx = new AudioContext(),
                    source = ctx.createOscillator(),
                    output = ctx.createMediaStreamDestination();
                source.connect(output);
                source.start();
                tracks.push(...output.stream.getTracks());
                return output.stream;
            }
        });
    });
    const { writes, errors } = await boot(page, 'mobile');
    await button(page, 'Quick actions').click();
    await page.getByText('Dictate a message').click();
    await expect(page.getByText('Listening', { exact: true })).toBeVisible();
    await page.waitForTimeout(500);
    await button(page, 'Finish speaking').last().click();
    await expect(page.getByLabel('Message Tars')).toHaveValue('Voice question');
    expect(writes).toEqual([]);
    await page.getByLabel('Message Tars').fill('');
    await button(page, 'Back to Talk').click();
    await button(page, 'Start voice conversation').click();
    await expect(page.getByText('Listening', { exact: true })).toBeVisible();
    await page.waitForTimeout(500);
    await button(page, 'Finish speaking').last().click();
    await expect(page.getByText('Listening', { exact: true })).toBeVisible();
    expect(writes.at(-1)?.body.text).toBe('Voice question');
    await button(page, 'End voice').click();
    expect(await page.title()).toBe('haptic');
    expect(
        await page.evaluate(() => ((window as any).tracks as MediaStreamTrack[]).map((t) => t.readyState))
    ).toEqual(['ended', 'ended', 'ended']);
    expect(errors).toEqual([]);
});

test('notifications are dismiss-only and a 401 forgets this tab', async ({ page }) => {
    const { inbox, errors } = await boot(page);
    inbox.items[0].kind = 'notice';
    await page.reload();
    await page.getByRole('main').getByText('Review draft').click();
    await expect(button(page, 'Dismiss')).toBeVisible();
    await expect(button(page, 'Review & approve once')).toHaveCount(0);
    await button(page, 'Close').click();
    await page.route('**/v2/devices', (r) => r.fulfill({ status: 401, json: { error: 'Revoked' } }));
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
    await button(page, 'Start voice conversation').click();
    await page.waitForFunction(() => !!(window as any).permit);
    await button(page, 'End voice').click();
    await page.evaluate(() => (window as any).permit());
    await expect(page).toHaveTitle('Released');
    await expect(page.getByText('Tap to talk')).toBeVisible();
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

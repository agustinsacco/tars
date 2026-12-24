import { expect, test, type Page } from '@playwright/test';

async function launch(page: Page, mobile = false) {
    const writes: unknown[] = [];
    await page.addInitScript((native) => {
        if (native) {
            Object.assign(window, {
                __TARS_MOBILE__: true,
                __TARS_WORKSPACE__: { chat: true, draft: 'Saved on Android' },
                events: [] as unknown[],
                ReactNativeWebView: {
                    postMessage: (raw: string) =>
                        (window as unknown as { events: unknown[] }).events.push(JSON.parse(raw))
                }
            });
        } else if (!sessionStorage.getItem('tars.session'))
            sessionStorage.setItem(
                'tars.session',
                JSON.stringify({ token: 'tab', deviceId: 'phone', fingerprint: 'ABCD' })
            );
    }, mobile);
    await page.route('**/v2/**', (r) => {
        const path = new URL(r.request().url()).pathname.slice(4);
        // Live updates are a read, although they are sent as a POST.
        if (r.request().method() !== 'GET' && path !== 'events')
            writes.push(r.request().postDataJSON());
        const fixtures: Record<string, unknown> = {
            hello: { version: 2, host: 'Sample', fingerprint: 'ABCD' },
            settings: { name: 'Tars', zone: 'UTC' },
            history: { messages: [] },
            inbox: { items: [] },
            calendar: { events: [], tasks: [] }
        };
        return r.fulfill({ json: fixtures[path] ?? {} });
    });
    return writes;
}

test('chat stays usable while history and voice load, with no automatic capture', async ({
    page
}) => {
    const writes = await launch(page);
    let release!: () => void;
    const gate = new Promise<void>((done) => {
        release = done;
    });
    for (const [path, json] of [
        [
            'history',
            {
                more: false,
                messages: [
                    {
                        id: 'one',
                        role: 'assistant',
                        text: 'Ready for the walk.',
                        at: '2026-11-12T12:00:00Z'
                    }
                ]
            }
        ],
        ['realtime/status', { available: true, stream: 2, language: 'auto' }]
    ] as const)
        await page.route('**/v2/' + path, async (r) => {
            await gate;
            await r.fulfill({ json });
        });
    await page.goto('/');
    const mic = page.getByRole('button', { name: 'Start voice conversation' });
    await expect(mic).toBeDisabled();
    await expect(page.getByText('Checking microphone support…')).toBeVisible();
    await expect(
        page.getByRole('region', { name: 'Conversation' }).getByRole('status')
    ).toBeVisible();
    await page.getByLabel('Message Tars').fill('Draft');
    await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
    release();
    await expect(mic).toBeEnabled();
    await expect(page.getByText('Ready for the walk.')).toBeVisible();
    await expect(page.getByText('Load older messages')).toHaveCount(0);
    await expect(page.getByLabel('Message Tars')).toHaveValue('Draft');
    expect(writes).toEqual([]);
});

test('chat and settings fit phones, keyboard-height windows and desktop without a mode picker', async ({
    page
}) => {
    await launch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    await expect(page.getByText('What’s on your mind?')).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Main' });
    for (const [width, height] of [
        [320, 600],
        [390, 410],
        [768, 740],
        [1024, 768],
        [1440, 900]
    ]) {
        await page.setViewportSize({ width, height });
        await expect(
            page.getByRole('button', { name: 'Start voice conversation' })
        ).toBeInViewport();
        await expect(page.getByLabel('Message Tars')).toBeInViewport();
        await expect(page.getByRole('group', { name: 'Talk mode' })).toHaveCount(0);
        await expect(page.getByText(/^(DEV|Classic|LIVE)$/)).toHaveCount(0);
        await expect(page.locator('.chatEmpty .signalMark')).toHaveCSS('animation-name', 'none');
        await nav.getByText('Settings').click();
        await expect(page.getByText('Advanced', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: /^Voice Voice Studio/ }).click();
        const panel = page.getByRole('dialog');
        await expect(panel).toBeVisible();
        expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await panel.getByText('Speaking speed').first().scrollIntoViewIfNeeded();
        await expect(panel.getByRole('button', { name: 'Close', exact: true })).toBeInViewport();
        await page.keyboard.press('Escape');
        await nav.getByText('Chat').click();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    }
});

test('only an update-capable Android launcher receives a native update request', async ({
    page
}) => {
    await launch(page, true);
    await page.goto('/');
    const settings = page.getByRole('button', { name: 'Settings', exact: true });
    const check = page.getByRole('button', { name: 'Check for Android updates' });
    await settings.click();
    await page.getByText('Updates', { exact: true }).click();
    await expect(check).toHaveCount(0);
    await page.addInitScript(() => Object.assign(window, { __TARS_UPDATES__: true }));
    await page.reload();
    await settings.click();
    await page.getByText('Updates', { exact: true }).click();
    await check.click();
    const events = await page.evaluate(() => (window as unknown as { events: unknown[] }).events);
    expect(events).toContainEqual({ type: 'updates' });
});

test('a tall Android screen uses native insets once and keeps the chat and mic visible', async ({
    page
}) => {
    await page.setViewportSize({ width: 412, height: 925 });
    await launch(page, true);
    await page.goto('/');
    await expect(page.getByRole('region', { name: 'Conversation' })).toBeVisible();
    const header = await page.locator('.appbar').boundingBox();
    const mark = await page.getByRole('button', { name: 'Start voice conversation' }).boundingBox();
    expect(header!.y).toBe(0);
    expect(mark!.y).toBeGreaterThan(header!.height);
    expect(mark!.y + mark!.height).toBeLessThan(925);
    await expect(page.getByRole('group', { name: 'Talk mode' })).toHaveCount(0);
    await expect(page.locator('#launch')).toBeHidden();
});

test('verified native resume refreshes the conversation without a reload, replay or microphone restart', async ({
    page
}) => {
    const writes = await launch(page, true);
    await page.goto('/');
    const draft = page.getByLabel('Message Tars');
    await expect(draft).toHaveValue('Saved on Android');
    await draft.fill('Unsent on this screen');
    const updated = page.waitForResponse('**/v2/history');
    await page.evaluate(() => window.dispatchEvent(new Event('tars:resume')));
    await updated;
    await expect(draft).toHaveValue('Unsent on this screen');
    await expect(page.locator('#launch')).toBeHidden();
    expect(writes).toEqual([]);
});
test('a slow reopen has a single branded gate, restores personal text only, and never sends it', async ({
    page
}) => {
    const writes = await launch(page);
    await page.goto('/');
    const field = page.getByLabel('Message Tars');
    await field.fill('Resume this text');
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route(
        '**/v2/hello',
        async (route) => {
            await blocked;
            return route.fallback();
        },
        { times: 1 }
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('status', { name: 'Opening Tars' })).toBeVisible();
    await expect(page.getByText('Forget this session')).toHaveCount(0);
    await expect(field).toHaveCount(0);
    release();
    await expect(field).toHaveValue('Resume this text');
    await expect(page.locator('#launch')).toBeHidden();
    await page.getByRole('button', { name: 'Privacy and scope' }).click();
    await page.getByRole('switch').click();
    await expect(field).toHaveValue('');
    await field.fill('Private scratch');
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
        'Private scratch'
    );
    await page.reload();
    await expect(field).toHaveValue('Resume this text');
    expect(writes).toEqual([]);
});

test('Android resumes the saved surface, signals readiness and does not persist a private draft', async ({
    page
}) => {
    await launch(page, true);
    await page.goto('/');
    const field = page.getByLabel('Message Tars');
    await expect(field).toHaveValue('Saved on Android');
    await field.fill('New draft');
    await page.getByRole('button', { name: 'Privacy and scope' }).click();
    await page.getByRole('switch').click();
    await field.fill('Native secret');
    const events = await page.evaluate(() => (window as unknown as { events: unknown[] }).events);
    expect(events).toContainEqual({ type: 'ready' });
    expect(events).toContainEqual({ type: 'workspace', value: { draft: 'New draft', chat: true } });
    expect(JSON.stringify(events)).not.toContain('Native secret');
});

test('speaking speed preserves saved choices and both new limits across web reloads', async ({
    page
}) => {
    await launch(page);
    await page.addInitScript(() => {
        if (!localStorage.getItem('tars.audio'))
            localStorage.setItem('tars.audio', JSON.stringify({ speed: '1.15×' }));
    });
    await page.goto('/');
    const speed = page.getByLabel('Speaking speed');
    for (const value of ['1.15×', '0.75×', '1.5×']) {
        if (value !== '1.15×') {
            await speed.selectOption(value);
            await page.reload();
        }
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('button', { name: /^Voice Voice Studio/ }).click();
        await expect(speed).toHaveValue(value);
    }
});

for (const extended of [false, true]) {
    test(`Android ${extended ? 'persists extended speed' : 'keeps the last compatible speed'} without losing other preferences or draft`, async ({
        page
    }) => {
        const writes = await launch(page, true);
        if (extended)
            await page.addInitScript(() =>
                Object.assign(window, { __TARS_EXTENDED_SPEED__: true })
            );
        await page.goto('/');
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('button', { name: /^Voice Voice Studio/ }).click();
        await page.getByRole('switch', { name: /Haptic cues/ }).click();
        const speed = page.getByLabel('Speaking speed');
        await speed.selectOption('0.9×');
        await speed.selectOption('1.5×');
        await expect(speed).toHaveValue('1.5×');
        await expect(page.getByText(/This speed is temporary/)).toHaveCount(extended ? 0 : 1);
        await page.getByRole('switch', { name: /Interrupt by speaking/ }).click();
        const events = await page.evaluate(
            () => (window as unknown as { events: { type: string }[] }).events
        );
        expect(events.filter(({ type }) => type === 'workspace').at(-1)).toEqual({
            type: 'workspace',
            value: {
                chat: true,
                draft: 'Saved on Android',
                audio: {
                    speed: extended ? '1.5×' : '0.9×',
                    barge: false,
                    haptic: false,
                    sensitivity: 'Balanced'
                }
            }
        });
        expect(events.some(({ type }) => type === 'logout')).toBe(false);
        expect(writes).toEqual([]);
    });
}

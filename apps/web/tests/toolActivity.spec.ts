import { test, expect, type Page } from '@playwright/test';

const host = { version: 2, host: 'Stark', fingerprint: 'ABCD-4567' };
const session = { deviceId: 'phone', token: 'ephemeral.test', fingerprint: host.fingerprint };
const settings = {
    name: 'Tars',
    tone: 'Dry',
    detail: 'Short',
    quiet: false,
    zone: 'UTC',
    model: 'Local',
    models: ['Local'],
    connections: []
};
const at = new Date().toISOString();
const history = [
    { id: 'turn-old.user', role: 'user', text: 'What is on today?', at },
    {
        id: 'turn-old.assistant',
        role: 'assistant',
        text: 'One meeting at noon.',
        at,
        tools: [
            {
                name: 'calendar',
                label: 'Calendar',
                state: 'done',
                elapsedMs: 420,
                summary: 'Found results'
            },
            { name: 'memory', label: 'Memory', state: 'failed', elapsedMs: 1500 },
            {
                name: 'bash',
                label: 'Shell',
                state: 'done',
                elapsedMs: 1,
                detail: 'git status --short',
                preview: '<img src=x onerror=alert(1)> clean'
            },
            // A state the app does not know is never rendered.
            { name: 'odd', label: 'Odd', state: 'exploded', elapsedMs: 1 }
        ]
    }
];

async function boot(page: Page, mode: 'web' | 'mobile') {
    const errors: string[] = [];
    const turn: { current: Record<string, unknown> } = { current: {} };
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(
        ({ mode, session }) => {
            if (mode === 'mobile')
                Object.assign(window, {
                    __TARS_MOBILE__: true,
                    ReactNativeWebView: { postMessage: () => undefined }
                });
            else sessionStorage.setItem('tars.session', JSON.stringify(session));
        },
        { mode, session }
    );
    await page.route('**/v2/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname.slice(4);
        const json = (json: unknown) => route.fulfill({ json });
        if (path === 'hello') return json(host);
        if (path === 'realtime/status') return json({ available: false });
        if (path === 'studio/status') return route.fulfill({ status: 404, json: {} });
        if (path === 'turns' && request.method() === 'POST') {
            const { id } = request.postDataJSON();
            turn.current = {
                id,
                state: 'running',
                text: '',
                activity: 'Reading calendar',
                tools: [{ name: 'calendar', label: 'Calendar', state: 'running', elapsedMs: 300 }]
            };
            return json({ id, state: 'queued' });
        }
        if (path.startsWith('turns/')) return json(turn.current);
        if (path === 'settings') return json(settings);
        if (path === 'history') return json({ messages: history });
        if (path === 'activity') return json({ available: true, workers: [] });
        if (path === 'inbox') return json({ items: [] });
        return json({});
    });
    await page.goto('/');
    return { errors, turn };
}

for (const mode of ['web', 'mobile'] as const)
    test(`${mode}: tool cards expand inline with every call, its input and its result`, async ({
        page
    }) => {
        const { errors, turn } = await boot(page, mode);
        await expect(page.getByRole('region', { name: 'Conversation' })).toBeVisible();
        const header = page.getByRole('button', {
            name: /^Used 3 tools: Calendar, Memory, Shell, /
        });
        await expect(header).toBeVisible();
        await expect(header).toHaveAttribute('aria-expanded', 'false');
        await expect(page.getByText('Found results')).toBeHidden();
        await header.focus();
        await page.keyboard.press('Enter');
        await expect(header).toHaveAttribute('aria-expanded', 'true');
        await expect(page.getByText('Found results')).toBeVisible();
        await expect(page.getByText('420 ms')).toBeVisible();
        await expect(page.getByText('Failed', { exact: true })).toBeVisible();
        await expect(page.getByText('1.5 s')).toBeVisible();
        await expect(page.getByText('Odd')).toHaveCount(0);
        // A call opens to its input and result, and host text is never treated as markup.
        const result = page.getByText('<img src=x onerror=alert(1)> clean');
        await expect(result).toBeHidden();
        await page.locator('.toolStep summary', { hasText: 'git status --short' }).click();
        await expect(result).toBeVisible();
        await expect(page.locator('.toolCards img')).toHaveCount(0);

        const field = page.getByLabel('Message Tars');
        await field.fill('What is on my calendar?');
        await field.press('Enter');
        const running = page.getByRole('button', { name: /^Using Calendar…, / });
        await expect(running).toBeVisible();
        await expect(running).toHaveAttribute('aria-expanded', 'true');
        await expect(page.locator('.chatLive .toolCard')).toContainText('Running');

        turn.current = {
            ...turn.current,
            state: 'done',
            text: 'You are free today.',
            activity: undefined,
            tools: [
                {
                    name: 'calendar',
                    label: 'Calendar',
                    state: 'done',
                    elapsedMs: 900,
                    summary: 'Nothing found'
                }
            ]
        };
        await expect(page.getByText('You are free today.')).toBeVisible();
        const settled = page.getByRole('button', { name: /^Used 1 tool: Calendar, 900 ms$/ });
        await expect(settled).toHaveAttribute('aria-expanded', 'false');
        await settled.click();
        await expect(page.getByText('Nothing found')).toBeVisible();
        expect(errors).toEqual([]);
    });

test('reduced motion stops the running indicator', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await boot(page, 'web');
    await page.getByLabel('Message Tars').fill('Check my calendar');
    await page.getByLabel('Message Tars').press('Enter');
    const glyph = page.locator('.chatLive .toolHeader .toolGlyph');
    await expect(glyph).toBeVisible();
    expect(await glyph.evaluate((node) => getComputedStyle(node).animationName)).toBe('none');
});

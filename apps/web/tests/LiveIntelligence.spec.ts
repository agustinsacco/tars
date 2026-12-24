import { expect, test, type Page } from '@playwright/test';
import type { IntelligenceView } from '../src/LiveIntelligence';

const balanced: IntelligenceView['settings'] = {
    preset: 'Balanced',
    instructions: '',
    temperature: 0.6,
    toolTemperature: 0,
    topP: 0.95,
    topK: 64,
    thinking: 'off',
    context: 4096,
    history: 'recent',
    maxTokens: 120,
    tools: ['capabilities', 'calendar', 'workers', 'skills', 'memory', 'mail_headers'],
    automatic: true,
    core: 'adaptive',
    endpoint: 'fixed'
};
const presets: IntelligenceView['presets'] = {
    Fast: { ...balanced, preset: 'Fast', temperature: 0.45, maxTokens: 96 },
    Balanced: balanced,
    Thoughtful: {
        ...balanced,
        preset: 'Thoughtful',
        thinking: 'on',
        context: 16384,
        history: 'hybrid',
        maxTokens: 284,
        core: 'frequent'
    }
};

async function launch(page: Page) {
    const state: IntelligenceView = {
        revision: 'version-1',
        settings: balanced,
        presets,
        versions: [],
        evaluation: {
            cases: 520,
            correct: 500,
            unsafe: 1,
            p95Ms: 830,
            summary: 'Synthetic examples in two languages'
        }
    };
    const fixtures: Record<string, unknown> = {
        hello: { version: 2, host: 'Example', fingerprint: 'test' },
        settings: { name: 'Tars', tone: 'Dry', detail: 'Short', zone: 'UTC' },
        calendar: { tasks: [], events: [] },
        inbox: { items: [] },
        history: { messages: [] },
        'realtime/status': { stream: 2, available: true, language: 'auto', pauseMs: 820 }
    };
    await page.addInitScript(() => {
        sessionStorage.setItem(
            'tars.session',
            JSON.stringify({ token: 'test', deviceId: 'phone', fingerprint: 'test' })
        );
    });
    let reads = 0;
    const writes: unknown[] = [];
    await page.route('**/v2/**', (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname.slice(4);
        if (path !== 'realtime/intelligence') {
            if (path !== 'events') expect(req.method()).toBe('GET');
            return route.fulfill({ json: fixtures[path] ?? {} });
        }
        expect(req.headers().authorization).toBe('Bearer test');
        if (req.method() === 'GET') reads++;
        else {
            expect(req.method()).toBe('POST');
            const body = req.postDataJSON();
            writes.push(body);
            if (body.action === 'test')
                return route.fulfill({
                    json: {
                        decision: 'calendar',
                        expected: body.scenario === 'chat' ? 'chat' : 'calendar',
                        passed: body.scenario !== 'chat',
                        elapsedMs: 148
                    }
                });
            if (body.revision !== state.revision)
                return route.fulfill({ status: 409, json: { error: 'private host detail' } });
            state.versions.push({ revision: state.revision, at: 1700000000000 });
            state.revision = `version-${state.versions.length + 1}`;
            state.settings = body.action === 'restore' ? balanced : body.settings;
        }
        return route.fulfill({ json: state });
    });
    await page.goto('/');
    const settings = page.getByRole('button', { name: 'Settings', exact: true });
    const panel = page.getByRole('dialog', { name: 'Intelligence' });
    const open = async () => {
        await settings.click();
        await page.getByText('Intelligence', { exact: true }).click();
        await expect(panel.getByLabel('Live instructions')).toBeVisible();
    };
    return { state, panel, settings, open, writes, reads: () => reads };
}

test('presets preserve restrictions, save against the edited revision and explicitly restore a prior version', async ({
    page
}) => {
    await page.setViewportSize({ width: 320, height: 600 });
    const { open, panel, writes } = await launch(page);
    await open();
    const save = panel.getByRole('button', { name: 'Save settings' });
    await expect(save).toBeDisabled();
    await expect(panel.getByRole('button', { name: 'Balanced' })).toHaveAttribute(
        'aria-pressed',
        'true'
    );
    await panel.getByText('Thinking & context').click();
    await panel.getByLabel('Ask Core for help').selectOption('off');
    await panel.getByText(/Read-only tools ·/).click();
    await panel.getByRole('switch', { name: /Automatic tool use/ }).click();
    await panel.getByRole('switch', { name: /Mail headers/ }).click();
    await panel.getByLabel('Live instructions').fill('Use a short example.');
    await panel.getByRole('button', { name: 'Fast' }).click();
    await panel.getByRole('button', { name: 'Thoughtful' }).click();
    await expect(panel.getByLabel('Ask Core for help')).toHaveValue('off');
    await expect(panel.getByLabel('Context budget')).toHaveValue('16384');
    await expect(panel.getByRole('switch', { name: /Mail headers/ })).not.toBeChecked();
    await panel.getByText('Reply length & sampling').click();
    await expect(panel.getByRole('slider', { name: 'Reply limit' })).toHaveValue('284');
    await panel.getByText(/Version history/).click();
    expect(writes).toEqual([]);
    await save.click();
    await expect(panel.getByText('Settings saved.')).toBeVisible();
    expect(writes).toEqual([
        {
            action: 'save',
            revision: 'version-1',
            settings: {
                ...presets.Thoughtful,
                instructions: 'Use a short example.',
                automatic: false,
                tools: balanced.tools.slice(0, -1),
                core: 'off'
            }
        }
    ]);
    await expect(save).toBeDisabled();
    await panel.getByLabel('Previous version').selectOption('version-1');
    await expect(panel).toContainText('This replaces instructions');
    expect(writes).toHaveLength(1);
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await panel.getByRole('button', { name: 'Restore this version' }).click();
    await expect(panel.getByText('Version restored.')).toBeVisible();
    await expect(panel.getByLabel('Live instructions')).toHaveValue('');
    await expect(panel.getByRole('switch', { name: /Mail headers/ })).toBeChecked();
    expect(writes[1]).toEqual({ action: 'restore', revision: 'version-2', target: 'version-1' });
});

test('draft controls stay local until a synthetic test or save and show the separate evaluation report', async ({
    page
}) => {
    const { open, panel, writes } = await launch(page);
    await open();
    await expect(panel).toContainText('500 of 520 routes matched · 1 unexpected read');
    await expect(panel).toContainText('Synthetic examples in two languages');
    await expect(panel).toContainText('830 ms');
    await expect(panel).toContainText('next Live turn on all devices');
    await expect(panel).toContainText('End of speech changes when you start a new session');
    await expect(
        panel.getByLabel('Ask Core for help').locator('option[value="first"]')
    ).toHaveCount(0);
    await expect(
        panel.getByLabel('Ask Core for help').locator('option[value="frequent"]')
    ).toHaveCount(1);
    const input = panel.getByLabel('Live instructions');
    await input.fill('a'.repeat(801));
    await expect(input).toHaveValue('a'.repeat(800));
    await input.fill('Draft example');
    await panel.getByText('Thinking & context').click();
    await panel.getByRole('combobox', { name: 'Thinking' }).selectOption('adaptive');
    await panel.getByLabel('Conversation history').selectOption('summary');
    await panel.getByLabel('Context budget').selectOption('32768');
    await panel.getByLabel('End of speech').selectOption('adaptive');
    await expect(panel).toContainText('Next Live session only');
    await expect(panel).toContainText('Adaptive pause');
    await panel.getByText('Reply length & sampling').click();
    await expect(panel.getByRole('slider', { name: 'Reply limit' })).toHaveAccessibleDescription(
        /40–512.*Gemma/
    );
    await expect(panel.getByRole('slider', { name: 'Top P' })).toHaveAccessibleDescription(
        /0.1–1.*90%/
    );
    for (const name of ['Reply temperature', 'Tool temperature', 'Reply limit'])
        await panel.getByRole('slider', { name }).press('End');
    for (const name of ['Top P', 'Top K']) await panel.getByRole('slider', { name }).press('Home');
    await panel.getByLabel('Scenario').selectOption('correction');
    expect(writes).toEqual([]);
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
        'Draft example'
    );
    await panel.getByRole('button', { name: 'Run test' }).click();
    await expect(panel).toContainText('Passed · 148 ms');
    expect(writes).toEqual([
        {
            action: 'test',
            scenario: 'correction',
            settings: {
                ...balanced,
                preset: 'Custom',
                instructions: 'Draft example',
                thinking: 'adaptive',
                history: 'summary',
                context: 32768,
                endpoint: 'adaptive',
                temperature: 1.2,
                toolTemperature: 1,
                maxTokens: 512,
                topP: 0.1,
                topK: 1
            }
        }
    ]);
    await panel.getByLabel('Scenario').selectOption('chat');
    await expect(panel).not.toContainText('Passed');
    await panel.getByRole('button', { name: 'Run test' }).click();
    await expect(panel).toContainText('Did not pass');
    await expect(panel).toContainText('Decision: calendar · Expected: chat');
    await panel.getByRole('button', { name: 'Discard' }).click();
    await expect(panel).not.toContainText('Did not pass');
    await expect(input).toHaveValue('');
    expect(writes).toHaveLength(2);
});

test('an outdated save is not replayed or silently rebased, and raw errors are hidden', async ({
    page
}) => {
    const { open, panel, state, writes } = await launch(page);
    await open();
    await panel.getByLabel('Live instructions').fill('Keep my draft');
    state.revision = 'newer';
    state.settings = presets.Fast;
    const save = panel.getByRole('button', { name: 'Save settings' });
    await save.click();
    await expect(panel.getByRole('alert')).toContainText('another device');
    await expect(panel).not.toContainText('private host detail');
    await expect(save).toBeDisabled();
    await expect(panel.getByLabel('Live instructions')).toHaveValue('Keep my draft');
    await panel.getByRole('button', { name: 'Reload & discard edits' }).click();
    await expect(panel.getByRole('button', { name: 'Fast' })).toHaveAttribute(
        'aria-pressed',
        'true'
    );
    await expect(panel.getByLabel('Live instructions')).toHaveValue('');
    expect(writes).toHaveLength(1);
});

test('closing discards instructions; private scope has no navigation or intelligence requests', async ({
    page
}) => {
    const { settings, open, panel, reads, writes } = await launch(page);
    expect(reads()).toBe(0);
    await open();
    await panel.getByLabel('Live instructions').fill('Unsaved example');
    await panel.getByText('Assistant').click();
    await expect(page.getByLabel('Assistant name')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+k');
    await page.getByRole('dialog').getByText('Intelligence').click();
    await expect(panel.getByLabel('Live instructions')).toHaveValue('');
    await panel.getByText('Voice', { exact: true }).click();
    await expect(page.getByLabel('Speaking speed')).toBeVisible();
    await page.keyboard.press('Escape');
    const previous = reads();
    await page.getByRole('button', { name: 'Privacy and scope' }).click();
    await page.getByRole('switch', { name: /Private conversation/ }).click();
    await settings.click();
    await expect(page.getByText('Intelligence')).toHaveCount(0);
    await page.keyboard.press('Control+k');
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByText('Intelligence')).toHaveCount(0);
    expect(reads()).toBe(previous);
    expect(writes).toEqual([]);
});

test('offers CLI and OAuth side by side and links only explicitly selected reads', async ({
    page
}) => {
    const { settings } = await launch(page);
    const requests: unknown[] = [];
    await page.route('**/v2/accounts/**', (route) => {
        const req = route.request();
        if (req.method() === 'POST') {
            expect(req.url()).toContain('/accounts/gws');
            requests.push(req.postDataJSON());
            return route.fulfill({ json: { ok: true } });
        }
        return route.fulfill({
            json: {
                accounts: [
                    {
                        provider: 'google',
                        registered: true,
                        status: requests.length ? 'ready' : 'disconnected',
                        operations: requests.length ? ['mail'] : [],
                        consented: ['mail'],
                        ...(requests.length ? { accountId: 'test', googleMethod: 'gws' } : {})
                    }
                ]
            }
        });
    });
    await settings.click();
    await page.getByText('Tools & connections', { exact: true }).click();
    await expect(page.getByRole('button', { name: 'Connect Google' })).toBeVisible();
    await page.getByRole('button', { name: 'Use Google Workspace CLI' }).click();
    await page.getByLabel('Primary email address').fill('owner@example.test');
    const submit = page.getByRole('button', { name: 'Verify and link CLI account' });
    await expect(submit).toBeDisabled();
    await page.getByText('Inbox headers', { exact: true }).click();
    await submit.click();
    await expect(page.getByText(/· Google Workspace CLI/)).toBeVisible();
    expect(requests).toEqual([
        { provider: 'google', email: 'owner@example.test', operations: ['mail'] }
    ]);
});

test('interrupting a pending synthetic test cancels it and resume does not replay it', async ({
    page
}) => {
    const { open, panel } = await launch(page);
    await open();
    let calls = 0;
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
        finish = resolve;
    });
    await page.route('**/v2/realtime/intelligence', async (route) => {
        calls++;
        await blocked;
        await route.fulfill({
            json: { passed: true, decision: 'x', expected: 'x', elapsedMs: 15 }
        });
    });
    await panel.getByRole('button', { name: 'Run test' }).click();
    await expect.poll(() => calls).toBe(1);
    await expect(panel.getByLabel('Live instructions')).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new Event('tars:interrupt')));
    await expect(panel.getByRole('alert')).toContainText('interrupted');
    await page.evaluate(() => window.dispatchEvent(new Event('tars:resume')));
    finish();
    await expect(panel.getByRole('button', { name: 'Run test' })).toBeEnabled();
    await expect(panel).not.toContainText('Passed');
    expect(calls).toBe(1);
});

test('an incompatible host does not expose controls or issue writes until an explicit retry', async ({
    page
}) => {
    const { settings, panel, writes, state } = await launch(page);
    delete state.evaluation;
    await page.route(
        '**/v2/realtime/intelligence',
        (route) => route.fulfill({ json: { ...state, versions: [null] } }),
        { times: 1 }
    );
    await settings.click();
    await page.getByText('Intelligence', { exact: true }).click();
    await expect(panel.getByRole('alert')).toContainText('unavailable');
    await expect(panel.getByLabel('Live instructions')).toHaveCount(0);
    await panel.getByRole('button', { name: 'Try again' }).click();
    await expect(panel.getByLabel('Live instructions')).toBeVisible();
    await expect(panel).not.toContainText('Host evaluation');
    expect(writes).toEqual([]);
});

test('Core first is host-gated and opening Intelligence from Voice preserves a saved Frequent route', async ({
    page
}) => {
    const { settings, state, panel, writes } = await launch(page);
    state.coreFirst = true;
    state.settings = { ...balanced, core: 'frequent' };
    await settings.click();
    await page.getByRole('button', { name: /^Voice Voice Studio/ }).click();
    await page.getByRole('dialog').getByText('Intelligence', { exact: true }).click();
    const route = panel.getByLabel('Ask Core for help');
    await expect(route).toHaveValue('frequent');
    await route.selectOption('first');
    await expect(panel).toContainText('not greetings or personal lookups');
    await expect(panel).toContainText('without giving it tools');
    await panel.getByRole('button', { name: 'Discard' }).click();
    await expect(route).toHaveValue('frequent');
    expect(writes).toEqual([]);
});

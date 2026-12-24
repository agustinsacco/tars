import { expect, test, type Page } from '@playwright/test';
import type { LiveSetupView } from '../src/RealtimeProfile';

const initial: LiveSetupView = {
    installed: false,
    enabled: false,
    running: false,
    ready: false,
    supported: true,
    backend: 'cpu',
    availableMiB: 8192,
    freeMiB: 20480,
    language: 'auto',
    pauseMs: 820,
    stage: 'idle',
    received: 0,
    total: 0
};
const ready = { installed: true, enabled: true, running: true, ready: true };
async function setup(page: Page, start: Partial<LiveSetupView> = {}, listening = false) {
    const state = { ...initial, ...start };
    const writes: unknown[] = [];
    let fail = false;
    let checks = 0;
    const fixtures: Record<string, unknown> = {
        hello: { version: 2, host: 'Live host', fingerprint: 'test' },
        settings: { name: 'Tars', tone: 'Dry', detail: 'Short', zone: 'UTC', connections: [] },
        calendar: { tasks: [], events: [] },
        inbox: { items: [] },
        history: { messages: [] },
        'speech/status': { service: 'managed', running: true, ready: true },
        'studio/status': {
            profile: { engine: 'piper', speaker: 'ryan', instructions: '', seed: 42 },
            catalog: [
                {
                    id: 'piper',
                    label: 'Piper',
                    runtime: 'Local speech',
                    description: 'Standard voice',
                    controls: [],
                    speakers: []
                }
            ],
            streaming: false,
            runtime: {
                supported: true,
                canUnload: false,
                installed: [],
                active: null,
                busy: false,
                message: '',
                failed: false,
                availableMiB: 0
            }
        }
    };
    await page.addInitScript(() =>
        sessionStorage.setItem(
            'tars.session',
            JSON.stringify({ token: 'test', deviceId: 'test', fingerprint: 'test' })
        )
    );
    await page.route('**/v2/**', (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname.slice(4);
        if (path === 'realtime/status')
            return route.fulfill({
                json: {
                    stream: 2,
                    available: state.ready,
                    language: state.language,
                    pauseMs: state.pauseMs
                }
            });
        if (path !== 'realtime/setup') {
            expect(path).not.toBe('realtime/start');
            return route.fulfill({ json: fixtures[path] ?? {} });
        }
        if (req.method() === 'GET') checks++;
        else {
            expect(req.method()).toBe('POST');
            const body = req.postDataJSON();
            writes.push(body);
            if (fail)
                return route.fulfill({
                    status: 503,
                    json: { error: 'private path or host error' }
                });
            switch (body.action) {
                case 'install':
                    Object.assign(state, {
                        stage: 'downloading',
                        received: 500,
                        total: 2000,
                        backend: body.backend
                    });
                    break;
                case 'configure':
                    Object.assign(state, { language: body.language, pauseMs: body.pauseMs });
                    break;
                case 'disable':
                    Object.assign(state, { enabled: false, running: false, ready: false });
                    break;
                case 'stop':
                    Object.assign(state, { running: false, ready: false });
                    break;
                case 'enable':
                    state.backend = body.backend;
                    Object.assign(state, ready);
                    break;
                case 'start':
                case 'restart':
                    Object.assign(state, ready);
                    break;
                default:
                    throw Error('Unexpected action');
            }
        }
        return route.fulfill({ json: state });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: /^Voice Voice Studio/ }).click();
    await page
        .getByText(listening ? 'Listening & recognition' : 'Voice infrastructure', { exact: true })
        .click();
    const panel = page.getByRole('region', { name: 'Live setup' });
    await expect(panel).toBeVisible();
    const click = (name: string) => panel.getByRole('button', { name, exact: true }).click();
    return {
        state,
        writes,
        panel,
        click,
        fail: () => {
            fail = true;
        },
        checks: () => checks
    };
}

test('packaged model details are read-only on narrow screens', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const { panel, writes } = await setup(page, {
        ...ready,
        model: {
            id: 'gemma-4-e4b-it-q4_0',
            runtime: 'llama.cpp',
            build: 'llama-b13526',
            quantization: 'Q4_0',
            nativeTools: true,
            thinking: true,
            maxContext: 32768,
            minimumMiB: 10240
        }
    });
    await panel.getByText('Model profile · Q4_0').click();
    await expect(panel.getByText('gemma-4-e4b-it-q4_0')).toBeVisible();
    await expect(panel).toContainText('llama.cpp · llama-b13526');
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(writes).toEqual([]);
});

test('owner consent authorizes one download, polls progress, and makes Live available without opening audio', async ({
    page
}) => {
    await page.setViewportSize({ width: 320, height: 600 });
    const { state, panel, writes, checks } = await setup(page);
    expect(writes).toEqual([]);
    const install = panel.getByRole('button', { name: 'Download & enable Live' });
    await expect(install).toBeDisabled();
    for (const source of [
        '5 GiB',
        '8 GiB of free disk',
        '10 GiB of available RAM',
        'Hugging Face',
        'GitHub',
        'PyPI'
    ])
        await expect(panel).toContainText(source);
    const consent = panel.getByRole('checkbox');
    await consent.check();
    await panel.getByLabel('Gemma compute device').selectOption('vulkan');
    await expect(consent).not.toBeChecked();
    await consent.check();
    await install.click();
    await expect(panel).toContainText('25%');
    await expect(panel.getByLabel('Gemma compute device')).toBeDisabled();
    await expect(install).toBeDisabled();
    await expect(consent).not.toBeChecked();
    expect(writes).toEqual([{ action: 'install', consent: true, backend: 'vulkan' }]);
    Object.assign(state, ready, { stage: 'idle' });
    await expect(panel).toContainText('Ready to talk');
    const done = checks();
    await page.waitForTimeout(1650);
    expect(checks()).toBe(done);
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.keyboard.press('Escape');
    await page.getByRole('navigation', { name: 'Main' }).getByText('Chat').click();
    await expect(page.getByRole('button', { name: 'Start voice conversation' })).toBeVisible();
    expect(writes).toHaveLength(1);
});

test('recognition changes, service management, and shared Voice Studio are separate explicit actions', async ({
    page
}) => {
    const { writes, panel, click } = await setup(page, ready, true);
    const pause = panel.getByRole('slider');
    await expect(pause).toHaveValue('820');
    await pause.press('Home');
    await expect(pause).toHaveValue('480');
    await pause.press('End');
    await expect(pause).toHaveValue('1500');
    await panel.getByLabel('Recognition language').selectOption('es');
    await click('Save recognition');
    await expect(panel.getByRole('button', { name: 'Save recognition' })).toBeDisabled();
    await panel.getByText('Voice infrastructure', { exact: true }).click();
    await click('Stop service');
    await click('Start service');
    await click('Restart service');
    await click('Disable Live');
    await click('Enable & start Live');
    await panel.getByLabel('Gemma compute device').selectOption('vulkan');
    await click('Apply device & restart');
    await panel.getByText('Voice Studio').click();
    await expect(page.getByRole('region', { name: 'Voice Studio' })).toBeVisible();
    expect(writes).toEqual([
        { action: 'configure', language: 'es', pauseMs: 1500 },
        { action: 'stop' },
        { action: 'start' },
        { action: 'restart' },
        { action: 'disable' },
        { action: 'enable', backend: 'cpu' },
        { action: 'enable', backend: 'vulkan' }
    ]);
});

test('unsupported host keeps Classic and cannot start a download', async ({ page }) => {
    const { writes, panel } = await setup(page, { supported: false });
    await expect(panel).toContainText('Use Classic');
    await expect(panel.getByRole('checkbox')).toHaveCount(0);
    expect(writes).toEqual([]);
});

test('setup failure does not expose host errors, retry automatically, or retain consent', async ({
    page
}) => {
    const { panel, fail, writes, click } = await setup(page, {
        stage: 'failed',
        problem: 'private host details'
    });
    await expect(panel.getByRole('alert')).toContainText('Check host resources');
    fail();
    await panel.getByRole('checkbox').check();
    await click('Download & enable Live');
    await expect.poll(() => writes.length).toBe(1);
    await expect(panel.getByRole('checkbox')).not.toBeChecked();
    await expect(panel).not.toContainText('private');
    await expect(panel.getByRole('button', { name: 'Download & enable Live' })).toBeDisabled();
});

test('recognition presets and runtime consent stay separate when switching screens', async ({
    page
}) => {
    await page.setViewportSize({ width: 320, height: 600 });
    const { panel, writes, click } = await setup(page, {
        ...ready,
        backends: ['cpu'],
        pauseMs: 913
    });

    await expect(panel).toContainText('Gemma 4 E4B runs through llama.cpp');
    await expect(panel).toContainText('Gufo on ROCm');
    await expect(panel).toContainText('Nemotron 3.5 transcribes speech on the host CPU');
    await expect(panel).toContainText('Core uses its own model');
    const selects = panel.getByRole('combobox');
    await expect(panel.getByLabel('Recognition language')).toHaveCount(0);
    await expect(selects.last()).toHaveAccessibleName('Gemma compute device');
    await expect(selects.last().locator('option')).toHaveText(['CPU', 'AMD GPU · Vulkan']);
    await selects.last().selectOption('vulkan');
    await expect(panel).toContainText('Installed runtimes: CPU.');
    await expect(panel).toContainText('additional llama.cpp runtime');
    await expect(panel.getByRole('button', { name: 'Download & enable Live' })).toBeDisabled();
    await expect(panel).toContainText('Live service · CPU');
    await panel.getByText('Listening & recognition', { exact: true }).click();
    await expect(panel).toContainText('Next Live session · All devices');
    await expect(panel).not.toContainText('Installed runtimes:');
    await expect(selects.first()).toHaveAccessibleName('Recognition language');
    const pause = panel.getByRole('slider', { name: 'Pause before sending' });
    await expect(pause).toHaveValue('913');
    for (const ms of [1200, 820, 590]) {
        const preset = panel.getByRole('button', { name: new RegExp(`${ms} ms`) });
        await preset.click();
        await expect(preset).toHaveAttribute('aria-pressed', 'true');
        await expect(pause).toHaveValue(String(ms));
    }
    await click('Discard');
    await expect(pause).toHaveValue('913');
    await panel.getByRole('button', { name: /Quick/ }).click();
    await selects.first().selectOption('en');
    expect(writes).toEqual([]);
    await click('Save recognition');
    await expect(panel).toContainText('Saved for the next Live session');
    await expect(panel.getByLabel('Gemma compute device')).toHaveCount(0);
    await expect(panel.getByRole('checkbox')).toHaveCount(0);
    expect(writes).toEqual([{ action: 'configure', language: 'en', pauseMs: 590 }]);
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('recognition failure keeps the draft without triggering service actions or retries', async ({
    page
}) => {
    const { writes, panel, click, fail } = await setup(page, ready, true);
    await panel.getByRole('button', { name: /Quick/ }).click();
    fail();
    await click('Save recognition');
    await expect(panel.getByRole('alert')).toContainText('Couldn’t confirm recognition settings');
    await expect(panel.getByRole('slider')).toHaveValue('590');
    await expect(panel).not.toContainText('private');
    await click('Discard');
    await expect(panel.getByRole('slider')).toHaveValue('820');
    expect(writes).toEqual([{ action: 'configure', language: 'auto', pauseMs: 590 }]);
});

test('Voice separates listening from host infrastructure without changing settings', async ({
    page
}) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const { panel, writes } = await setup(page, ready, true);
    await expect(panel.getByLabel('Recognition language')).toBeVisible();
    await expect(panel.getByLabel('Gemma compute device')).toHaveCount(0);
    await panel.getByText('Voice infrastructure', { exact: true }).click();
    await expect(panel.getByLabel('Gemma compute device')).toBeVisible();
    await expect(panel.getByLabel('Recognition language')).toHaveCount(0);
    await expect(panel.getByText('Speech service', { exact: true })).toBeVisible();
    await expect(panel.getByText('Restart service')).toBeVisible();
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.getByRole('dialog').getByRole('button', { name: 'Voice', exact: true }).click();
    await page.getByText('Voice infrastructure', { exact: true }).click();
    await expect(panel.getByLabel('Gemma compute device')).toBeVisible();
    expect(writes).toEqual([]);
});

test('Voice explains interruption and speed and keeps those controls local', async ({ page }) => {
    const { writes } = await setup(page, ready, true);
    await page.getByRole('dialog').getByRole('button', { name: 'Voice', exact: true }).click();
    const voice = page.getByRole('dialog', { name: 'Voice' });
    await expect(voice).toContainText('Saved on host · All devices');
    await expect(voice).toContainText('This device · Playback');
    await expect(voice).toContainText('The pitch stays the same');
    await expect(voice).toContainText('doesn’t cancel work');
    await expect(voice).toContainText('stops when it hears words');
    await expect(voice).toContainText('Gentle waits for two words');
    await voice.getByLabel('Speaking speed').selectOption('1.5×');
    const sensitivity = voice.getByLabel('Interruption sensitivity');
    await sensitivity.selectOption('Quick');
    await voice.getByRole('switch', { name: /Interrupt by speaking/ }).click();
    await expect(sensitivity).toHaveCount(0);
    expect(
        await page.evaluate(() => JSON.parse(localStorage.getItem('tars.audio')!))
    ).toMatchObject({ barge: false, sensitivity: 'Quick', speed: '1.5×' });
    expect(writes).toEqual([]);
});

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
async function setup(page: Page, start: Partial<LiveSetupView> = {}) {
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
    await page.getByText('Voice & touch').click();
    await page.getByText('Live voice', { exact: true }).click();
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

test('owner consent authorizes one download, polls progress, and makes Live available without opening audio', async ({
    page
}) => {
    await page.setViewportSize({ width: 320, height: 600 });
    const { state, panel, writes, checks } = await setup(page);
    expect(writes).toEqual([]);
    const install = panel.getByRole('button', { name: 'Download & enable Live' });
    await expect(install).toBeDisabled();
    for (const source of ['5 GiB', 'Hugging Face', 'GitHub', 'PyPI'])
        await expect(panel).toContainText(source);
    const consent = panel.getByRole('checkbox');
    await consent.check();
    await panel.getByLabel('Compute device').selectOption('vulkan');
    await expect(consent).not.toBeChecked();
    await consent.check();
    await install.click();
    await expect(panel).toContainText('25%');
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
    await page.getByRole('navigation', { name: 'Main' }).getByText('Talk').click();
    await expect(page.getByRole('button', { name: 'Start live audio' })).toBeVisible();
    expect(writes).toHaveLength(1);
});

test('recognition changes, service management, and shared Voice Studio are separate explicit actions', async ({
    page
}) => {
    const { writes, panel, click } = await setup(page, ready);
    const pause = panel.getByRole('slider');
    await expect(pause).toHaveValue('820');
    await pause.press('Home');
    await expect(pause).toHaveValue('480');
    await pause.press('End');
    await expect(pause).toHaveValue('1500');
    await panel.getByLabel('Recognition language').selectOption('es');
    await click('Save recognition');
    await expect(panel.getByRole('button', { name: 'Save recognition' })).toBeDisabled();
    await click('Stop service');
    await click('Start service');
    await click('Restart service');
    await click('Disable Live');
    await click('Enable & start Live');
    await panel.getByLabel('Compute device').selectOption('vulkan');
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

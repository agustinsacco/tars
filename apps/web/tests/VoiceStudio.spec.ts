import { expect, test, type Page } from '@playwright/test';
import type { StudioProfile } from '../src/VoiceStudio';

const catalog = [
    {
        id: 'piper',
        label: 'Piper',
        runtime: 'Local speech',
        description: 'Standard voice',
        controls: [],
        speakers: []
    },
    {
        id: 'ensemble',
        label: 'Ensemble',
        runtime: 'Local CPU',
        description: 'Choose a speaker.',
        controls: ['speaker'],
        speakers: ['ash', 'rio']
    },
    {
        id: 'sketch',
        label: 'Sketch',
        runtime: 'Studio GPU',
        description: 'Shape a voice with words.',
        controls: ['instructions', 'seed'],
        speakers: []
    }
];
const piper: StudioProfile = { engine: 'piper', speaker: 'ryan', instructions: '', seed: 42 };
async function openStudio(page: Page, profile = piper) {
    const writes: { path: string; body: unknown }[] = [];
    const runtime = {
        supported: true,
        canUnload: false,
        installed: ['sketch'],
        active: 'sketch' as string | null,
        busy: false,
        message: '',
        failed: false,
        availableMiB: 8192
    };
    const host = { profile, runtime, catalog };
    let lastTest: { firstMs: number; totalMs: number; audioMs: number } | undefined;
    const fixtures: Record<string, unknown> = {
        hello: { version: 2, host: 'Studio host', fingerprint: 'test' },
        settings: { name: 'Tars', tone: 'Dry', detail: 'Short', zone: 'UTC' },
        calendar: { tasks: [], events: [] },
        inbox: { items: [] },
        history: { messages: [] },
        'speech/status': { service: 'managed', running: true, ready: true }
    };
    await page.addInitScript(() => {
        const audioFocus: boolean[] = [];
        Object.assign(window, {
            __TARS_MOBILE__: true,
            audioFocus,
            ReactNativeWebView: {
                postMessage(raw: string) {
                    const message = JSON.parse(raw);
                    if (message.type === 'audio') audioFocus.push(message.active);
                }
            }
        });
    });
    await page.route('**/v2/**', (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname.slice(4);
        if (!path.startsWith('studio/')) return route.fulfill({ json: fixtures[path] });
        if (req.method() === 'POST') {
            const body = req.postDataJSON();
            writes.push({ path, body });
            if (path === 'studio/install') {
                runtime.busy = true;
                runtime.message = 'Downloading model';
            }
            if (path === 'studio/load')
                runtime.active = body.engine === 'piper' ? null : body.engine;
            if (path === 'studio/profile') host.profile = body;
            if (path === 'studio/test') lastTest = { firstMs: 86, totalMs: 901, audioMs: 1250 };
            if (path === 'studio/stream')
                return route.fulfill({
                    json: {
                        id: 'preview',
                        pcm: Buffer.alloc(48000 * (body.text === 'Long sample' ? 5 : 0.1)).toString(
                            'base64'
                        ),
                        done: true
                    }
                });
        }
        return route.fulfill({
            json: { ...host, lastTest, streaming: runtime.active === host.profile.engine }
        });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByText('Voice & touch').click();
    const studio = page.getByRole('region', { name: 'Voice Studio' });
    const button = (name: string) => studio.getByRole('button', { name, exact: true });
    const model = studio.getByRole('combobox', { name: /Voice model/ });
    await expect(model).toHaveValue(profile.engine);
    return { studio, button, model, writes, runtime };
}

test('studio requires fresh consent per model, polls installation and keeps loading separate from saving', async ({
    page
}) => {
    const { studio, button, model, writes, runtime } = await openStudio(page);
    await expect(button('Preview')).toHaveCount(0);
    await model.selectOption('ensemble');
    await expect(model.getByRole('option', { name: 'Ensemble' })).toHaveCount(1);
    await expect(studio.getByText('Local CPU', { exact: true })).toBeVisible();
    const consent = studio.getByRole('switch', { name: /Allow local download/ });
    await expect(button('Install model')).toBeDisabled();
    await consent.click();
    await model.selectOption('sketch');
    await model.selectOption('ensemble');
    await expect(consent).not.toBeChecked();
    expect(writes).toEqual([]);
    await consent.click();
    await button('Install model').click();
    await expect(studio.getByText('Downloading model')).toBeVisible();
    await expect(button('Install model')).toBeDisabled();
    runtime.busy = false;
    runtime.message = '';
    runtime.installed.push('ensemble');
    await button('Load model').click();
    await expect(studio.getByText('Saved voice · Piper')).toBeVisible();
    await expect(studio.getByText('Loaded · Ensemble')).toBeVisible();
    await expect(studio.getByLabel('Voice description')).toHaveCount(0);
    await expect(studio.getByLabel('Seed')).toHaveCount(0);
    await studio.getByRole('combobox', { name: 'Speaker', exact: true }).selectOption('rio');
    await button('Save voice').click();
    await expect(studio.getByText('Streaming from this host')).toBeVisible();
    await button('Test speed').click();
    for (const metric of ['86 ms', '901 ms', '1250 ms'])
        await expect(studio.getByText(metric)).toBeVisible();
    await model.selectOption('piper');
    await button('Unload Ensemble').click();
    await expect(studio.getByText(/Piper fallback/)).toBeVisible();
    await button('Save voice').click();
    await expect(studio.getByText('Saved voice · Piper')).toBeVisible();
    expect(writes).toEqual([
        { path: 'studio/install', body: { engine: 'ensemble', consent: true } },
        { path: 'studio/load', body: { engine: 'ensemble' } },
        { path: 'studio/profile', body: { ...piper, engine: 'ensemble', speaker: 'rio' } },
        { path: 'studio/test', body: {} },
        { path: 'studio/load', body: { engine: 'piper' } },
        { path: 'studio/profile', body: piper }
    ]);
});

test('studio validates a draft, auditions it without saving, and preserves it on refresh', async ({
    page
}) => {
    const { studio, button, model, writes } = await openStudio(page);
    await model.selectOption('sketch');
    await expect(button('Preview')).toBeDisabled();
    await expect(studio.getByLabel('Speaker')).toHaveCount(0);
    const instructions = studio.getByLabel(/Voice description/);
    const seed = studio.getByLabel('Seed', { exact: true });
    await expect(instructions).toHaveAttribute('maxlength', '500');
    await expect(studio.getByLabel('Preview text')).toHaveAttribute('maxlength', '240');
    await instructions.fill('Warm and precise.');
    for (const invalid of ['0', '2.5', '2147483648', '']) {
        await seed.fill(invalid);
        await expect(button('Preview')).toBeDisabled();
        await expect(button('Save voice')).toBeDisabled();
    }
    await button('New seed').click();
    await expect(button('Save voice')).toBeEnabled();
    await seed.fill('2147483647');
    await button('Refresh studio status').click();
    await expect(seed).toHaveValue('2147483647');
    await studio.getByLabel('Preview text').fill('Quick sample');
    await button('Preview').click();
    const preview = {
        ...piper,
        engine: 'sketch',
        instructions: 'Warm and precise.',
        seed: 2147483647
    };
    await expect
        .poll(() => writes)
        .toEqual([{ path: 'studio/stream', body: { text: 'Quick sample', preview } }]);
    await button('Save voice').click();
    await expect(studio.getByText('Saved voice · Sketch')).toBeVisible();
    await expect(button('Voice saved')).toBeDisabled();
    expect(writes.at(-1)).toEqual({ path: 'studio/profile', body: preview });
    for (const width of [320, 390, 1024]) {
        await page.setViewportSize({ width, height: 740 });
        expect(
            await page.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth)
        ).toBe(true);
    }
});

test('studio stops preview on request, audio interruption and close; releases native focus each time', async ({
    page
}) => {
    const { studio, button, writes } = await openStudio(page, {
        ...piper,
        engine: 'sketch',
        instructions: 'Quiet.'
    });
    const focus = () =>
        page.evaluate(() => (window as Window & { audioFocus?: boolean[] }).audioFocus);
    await page.route(
        '**/v2/studio/stream',
        (route) => route.fulfill({ status: 409, json: { error: 'Model busy' } }),
        { times: 1 }
    );
    await button('Preview').click();
    await expect(studio.getByRole('alert')).toHaveText('Model busy');
    await expect.poll(focus).toEqual([true, false]);
    await studio.getByLabel('Preview text').fill('Long sample');
    for (const stop of ['stop', 'interrupt', 'close']) {
        await button('Preview').click();
        await expect(button('Stop preview')).toBeVisible();
        if (stop === 'stop') await button('Stop preview').click();
        if (stop === 'interrupt')
            await page.evaluate(() => window.dispatchEvent(new Event('tars:interrupt')));
        if (stop === 'close')
            await page.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(button('Stop preview')).toHaveCount(0);
    }
    await expect.poll(focus).toEqual([true, false, true, false, true, false, true, false]);
    expect(writes.some((w) => w.path === 'studio/profile')).toBe(false);
});

test('studio offers recovery even after GPU access is lost', async ({ page }) => {
    const { button, runtime, writes } = await openStudio(page);
    Object.assign(runtime, { supported: false, active: null, failed: true, canUnload: true });
    await button('Refresh studio status').click();
    await button('Unload GPU voice').click();
    await expect.poll(() => writes).toEqual([{ path: 'studio/load', body: { engine: 'piper' } }]);
});

test('studio explains unavailable models and leaves Local speech usable on older hosts', async ({
    page
}) => {
    const { studio, button, model, runtime, writes } = await openStudio(page);
    runtime.supported = false;
    runtime.failed = true;
    runtime.message = 'Missing accelerator';
    runtime.active = null;
    await button('Refresh studio status').click();
    await expect(studio.getByRole('alert')).toHaveText('Missing accelerator');
    await model.selectOption('ensemble');
    await expect(studio.getByText(/doesn’t support this runtime/)).toBeVisible();
    await expect(button('Install model')).toHaveCount(0);
    await page.route('**/v2/studio/status', (r) =>
        r.fulfill({ status: 404, json: { error: 'Not found' } })
    );
    await button('Refresh studio status').click();
    await expect(page.getByText(/Voice Studio isn’t available/)).toBeVisible();
    await expect(page.getByText('Ready to talk')).toBeVisible();
    expect(writes).toEqual([]);
});

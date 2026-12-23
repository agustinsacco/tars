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
const localModels = [
    catalog[0],
    {
        id: 'custom',
        label: 'Qwen3-TTS · CustomVoice',
        runtime: 'Gufo',
        description: '1.7B · Choose a consistent preset speaker.',
        controls: ['speaker', 'seed'],
        speakers: [
            'ryan',
            'aiden',
            'serena',
            'vivian',
            'uncle_fu',
            'dylan',
            'eric',
            'ono_anna',
            'sohee'
        ]
    },
    {
        id: 'design',
        label: 'Qwen3-TTS · VoiceDesign',
        runtime: 'Gufo',
        description: '1.7B · Describe tone, pace and delivery in your own words.',
        controls: ['instructions', 'seed'],
        speakers: []
    }
];
const piper: StudioProfile = { engine: 'piper', speaker: 'ryan', instructions: '', seed: 42 };
async function openStudio(page: Page, profile = piper, models = catalog) {
    const writes: { path: string; body: unknown }[] = [];
    const installed = models.some((m) => m.id === 'design') ? ['design', 'custom'] : ['sketch'];
    const runtime = {
        supported: true,
        canUnload: false,
        installed,
        active: installed[0] as string | null,
        busy: false,
        message: '',
        failed: false,
        availableMiB: 8192
    };
    const host = { profile, runtime, catalog: models };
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
    await page.getByRole('button', { name: /^Voice Voice Studio/ }).click();
    await page.getByRole('dialog').getByText('Voice Studio', { exact: true }).click();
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
    await page.getByRole('button', { name: 'Voice', exact: true }).click();
    await page.keyboard.press('Escape');
    await page.getByText('Advanced', { exact: true }).click();
    await page.getByText('Speech services', { exact: true }).click();
    await expect(page.getByText('Ready to talk')).toBeVisible();
    expect(writes).toEqual([]);
});

test('VoiceDesign cards audition a reproducible draft without replacing the saved voice', async ({
    page
}) => {
    const { studio, button, writes } = await openStudio(page, piper, localModels);
    await studio.getByRole('button', { name: /^Qwen3-TTS · VoiceDesign/ }).click();
    await expect(studio.getByText('Warm · measured')).toBeVisible();
    await expect(studio.getByLabel('Voice description')).toHaveValue(/^A warm, low voice/);
    await expect(studio.getByLabel('Seed', { exact: true })).toBeVisible();
    await expect(button('Copy recipe')).not.toBeVisible();
    await studio.getByLabel('Preview text').fill('Long sample');
    await button('Listen to Spark').click();
    await expect(button('Stop Spark')).toBeVisible();
    await expect(button('Save voice')).toBeDisabled();
    const preview = {
        ...piper,
        engine: 'design',
        seed: 318,
        instructions:
            'Bright and conversational, with a quick rhythm and a light lift at the end of each phrase.'
    };
    await expect
        .poll(() => writes)
        .toEqual([{ path: 'studio/stream', body: { text: 'Long sample', preview } }]);
    await button('Stop Spark').click();
    await expect(studio.getByText('Saved voice · Piper')).toBeVisible();
    await expect(studio.getByLabel('Voice description')).toHaveValue(preview.instructions);
    await expect(studio.getByLabel('Seed', { exact: true })).toHaveValue('318');
    await button('Save voice').click();
    await expect(
        studio.getByRole('status').filter({ hasText: 'Streaming from this host' })
    ).toContainText('Spark');
    expect(writes.at(-1)).toEqual({ path: 'studio/profile', body: preview });
    for (const width of [320, 390, 1024]) {
        await page.setViewportSize({ width, height: 740 });
        expect(
            await page.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth)
        ).toBe(true);
    }
});

test('CustomVoice lists only host speakers, keeps loading explicit, and rejects unsupported recipes', async ({
    page
}) => {
    const { studio, button, writes } = await openStudio(page, piper, localModels);
    await studio.getByRole('button', { name: /CustomVoice/ }).click();
    await expect(studio.getByText('Ono Anna', { exact: true })).toBeVisible();
    await expect(button('Listen to Ono Anna')).toHaveCount(0);
    await studio.getByRole('button', { name: /Uncle Fu/ }).click();
    expect(writes).toEqual([]);
    await button('Load model').click();
    await expect(studio.getByRole('heading', { name: 'Voice directions' })).toHaveCount(0);
    await expect(studio.getByLabel('Voice description')).toHaveCount(0);
    await expect(studio.getByRole('combobox', { name: 'Accent' })).toHaveCount(0);
    await expect(studio.getByRole('combobox', { name: 'Speaker' })).toBeVisible();
    await expect(studio.getByRole('button', { name: /^Listen to / })).toHaveCount(9);
    await expect(studio.getByRole('button', { name: /^Uncle Fu/ })).toHaveAttribute(
        'aria-pressed',
        'true'
    );
    await button('Listen to Ono Anna').click();
    await expect
        .poll(() => writes)
        .toEqual([
            { path: 'studio/load', body: { engine: 'custom' } },
            {
                path: 'studio/stream',
                body: {
                    text: expect.any(String),
                    preview: { ...piper, engine: 'custom', speaker: 'ono_anna' }
                }
            }
        ]);
    await studio.getByText(/Voice recipe/).click();
    const recipe = { engine: 'custom', speaker: 'ono_anna', seed: 42 };
    await expect(studio.locator('code')).toHaveText(JSON.stringify(recipe));
    const paste = studio.getByLabel(/Paste recipe/);
    for (const invalid of [
        'not JSON',
        ...[
            { speaker: 'missing' },
            { engine: 'design' },
            { seed: 0 },
            { seed: 1.2 },
            { seed: '1' },
            { instructions: 'unexpected' }
        ].map((fields) => JSON.stringify({ ...recipe, ...fields }))
    ]) {
        await paste.fill(invalid);
        await button('Use as draft').click();
        await expect(studio.getByRole('alert')).toContainText('Check the model');
        await expect(studio.locator('code')).toHaveText(JSON.stringify(recipe));
    }
    await paste.fill(JSON.stringify({ ...recipe, speaker: 'ryan', seed: 77 }));
    await button('Use as draft').click();
    await expect(studio.getByRole('combobox', { name: 'Speaker', exact: true })).toHaveValue(
        'ryan'
    );
    await expect(studio.getByLabel('Seed', { exact: true })).toHaveValue('77');
    expect(writes).toHaveLength(2);
});

test('private designs require reveal before copy; recall and return to saved stay local', async ({
    page
}) => {
    const copied: string[] = [];
    await page.exposeFunction('captureRecipe', (text: string) => copied.push(text));
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
            value: {
                writeText: (window as Window & { captureRecipe?: (text: string) => void })
                    .captureRecipe
            }
        });
    });
    const saved = {
        ...piper,
        engine: 'design',
        seed: 27,
        instructions: 'Private description for a low, soft voice.'
    };
    const { studio, button, writes } = await openStudio(page, saved, localModels);
    const masked = async () => {
        await expect(studio).not.toContainText(saved.instructions);
        await expect(studio.getByLabel('Voice description')).toHaveCount(0);
        await expect(studio.getByRole('combobox', { name: 'Tone' })).toHaveCount(0);
        await expect(button('Copy recipe')).toHaveCount(0);
        await expect(button('Show description')).toBeVisible();
    };
    await masked();
    await studio.getByText(/Voice recipe/).click();
    await masked();
    await studio.getByLabel('Seed', { exact: true }).fill('28');
    await masked();
    await button('Return to saved voice').click();
    await button('Show description').click();
    await expect(studio.getByLabel('Voice description')).toHaveValue(saved.instructions);
    await button('Copy recipe').click();
    await expect(studio.getByText('Recipe copied')).toBeVisible();
    expect(copied).toEqual([
        JSON.stringify({ engine: 'design', instructions: saved.instructions, seed: 27 })
    ]);
    await button('Hide description').click();
    await masked();
    await studio.getByRole('button', { name: /^Atlas/ }).click();
    const paste = studio.getByLabel(/Paste recipe/);
    for (const instructions of ['', ' '.repeat(4), 'a'.repeat(501), 'a\0b', 42]) {
        await paste.fill(JSON.stringify({ engine: 'design', seed: 27, instructions }));
        await button('Use as draft').click();
        await expect(studio.getByRole('alert')).toContainText('Check the model');
    }
    await paste.fill(copied[0]);
    await button('Use as draft').click();
    await expect(paste).toHaveValue('');
    await masked();
    await expect(button('Voice saved')).toBeDisabled();
    expect(writes).toEqual([]);
    await button('Preview').click();
    await expect
        .poll(() => writes)
        .toEqual([{ path: 'studio/stream', body: { text: expect.any(String), preview: saved } }]);
});

test('saved Relay opens directly on its exact directions and swaps English and Spanish accent cues', async ({
    page
}) => {
    await page.setViewportSize({ width: 360, height: 740 });
    const saved = {
        ...piper,
        engine: 'design',
        seed: 614,
        instructions: [
            'Keep the tone warm and reassuring, even on short replies.',
            'Use a low, resonant speaking register without vocal fry.',
            'Deliver dry humor with an understated, wry inflection, as if stating a fact.',
            'Keep a measured rhythm, with a short beat before an aside.',
            'Speak with a General American accent and clear final R sounds.',
            'Give the voice a subtle machine-like precision, with clean consonants and little breath noise.'
        ].join('\n')
    };
    const { studio, button, writes } = await openStudio(page, saved, localModels);
    const active = studio.getByRole('status').filter({ hasText: 'Streaming from this host' });
    await expect(active).toContainText('Active · Relay');
    await expect(studio.getByRole('heading', { name: 'Voice directions' })).toBeInViewport();
    const direction = (name: string) => studio.getByRole('combobox', { name, exact: true });
    await expect(direction('Tone')).toBeInViewport();
    const description = studio.getByLabel('Voice description');
    await expect(description).toHaveValue(saved.instructions);
    await expect(button('Voice saved')).toBeDisabled();
    const previewText = studio.getByLabel('Preview text');
    const previewTop = await previewText.evaluate((el) => el.getBoundingClientRect().top);
    for (const [name, label] of Object.entries({
        Tone: 'Warm',
        Pitch: 'Low',
        Delivery: 'Wry',
        Pace: 'Measured',
        Accent: 'American',
        Texture: 'Mechanical'
    })) {
        const select = direction(name);
        await expect(select).toBeVisible();
        await expect(select).toHaveAccessibleDescription(/.+/);
        await expect(select.locator('option:checked')).toHaveText(label);
        expect(await select.evaluate((el) => el.closest('details') === null)).toBe(true);
        expect(await select.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThan(
            previewTop
        );
    }
    const accent = direction('Accent');
    await expect(accent.locator('optgroup[label="English"]')).toContainText('Irish');
    await expect(accent.locator('optgroup[label="Spanish"]')).toContainText('Rioplatense');
    await accent.selectOption({ label: 'Irish' });
    await expect(description).toHaveValue(/Irish English/);
    await accent.selectOption({ label: 'Rioplatense' });
    await direction('Delivery').selectOption({ label: 'Deadpan' });
    const edited = await description.inputValue();
    expect(edited).toContain('Rioplatense Spanish');
    expect(edited).toContain('deadpan');
    expect(edited).not.toMatch(/Irish English|American|wry/);
    expect(edited.split('\n')).toHaveLength(6);
    await expect(active).toContainText('Active · Relay');
    await expect(studio.getByRole('status').filter({ hasText: 'Draft' })).toContainText(
        'Custom design'
    );
    await expect(button('Save voice')).toBeEnabled();
    for (const width of [360, 1024]) {
        await page.setViewportSize({ width, height: 740 });
        expect(
            await page.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth)
        ).toBe(true);
    }
    expect(writes).toEqual([]);
    const text = 'Buenos días. ¿Cómo estás?';
    await previewText.fill(text);
    await button('Preview').click();
    await expect
        .poll(() => writes)
        .toEqual([
            { path: 'studio/stream', body: { text, preview: { ...saved, instructions: edited } } }
        ]);
    await button('Return to saved voice').click();
    await expect(description).toHaveValue(saved.instructions);
    await button('Voice library ↓').click();
    await expect(studio.getByRole('heading', { name: 'Voice library' })).toBeInViewport();
    await expect(studio.getByRole('button', { name: /^Relay/ })).toHaveAttribute(
        'aria-pressed',
        'true'
    );
    await studio.getByRole('button', { name: /^Harbor/ }).click();
    await expect(studio.getByRole('heading', { name: 'Voice directions' })).toBeInViewport();
    await expect(description).toHaveValue(/^A warm, low voice/);
});

test('VoiceDesign shapes Relay and compares snapshots without replacing Uncle Fu until Save voice', async ({
    page
}) => {
    const uncle = { ...piper, engine: 'custom', speaker: 'uncle_fu', seed: 81 };
    const { studio, button, model, writes, runtime } = await openStudio(page, uncle, localModels);
    runtime.active = 'custom';
    await button('Refresh studio status').click();
    await expect(studio.getByText('Loaded · Qwen3-TTS · CustomVoice')).toBeVisible();
    await model.selectOption('design');
    await studio.getByRole('button', { name: /^Relay/ }).click();
    await expect(button('Listen to Relay')).toHaveCount(0);
    await expect(button('Add draft as A')).toHaveCount(0);
    await expect(studio.getByText(/This replaces Qwen3-TTS · CustomVoice/)).toBeVisible();
    await expect(studio.getByRole('combobox', { name: 'Delivery' })).toBeVisible();
    await expect(button('Save voice')).toHaveCount(0);
    expect(writes).toEqual([]);
    await button('Load model').click();
    await expect(studio.getByText(/Piper fallback/)).toBeVisible();
    const description = studio.getByLabel('Voice description');
    const relay = await description.inputValue();
    for (const cue of ['warm', 'low', 'understated', 'wry', 'measured', 'American', 'machine-like'])
        expect(relay).toContain(cue);
    const phrase = 'The odds are excellent. For someone.';
    const text = studio.getByLabel('Preview text');
    await text.fill('   ');
    await expect(button('Add draft as A')).toBeDisabled();
    await text.fill(phrase);
    await button('Add draft as A').click();
    await expect(button('Draft is A')).toBeDisabled();
    await studio.getByLabel('Label for A').fill('Baseline');
    for (const [name, label] of [
        ['Pace', 'Brisk'],
        ['Accent', 'Australian'],
        ['Texture', 'Airy']
    ]) {
        await studio.getByRole('combobox', { name, exact: true }).selectOption({ label });
    }
    const tuned = await description.inputValue();
    expect(tuned).toContain('briskly');
    expect(tuned).toContain('Australian');
    expect(tuned).toContain('airy');
    expect(tuned).not.toMatch(/measured|American|machine-like/);
    expect(tuned).toContain('wry');
    const seed = studio.getByLabel('Seed', { exact: true });
    await seed.fill('0');
    await expect(button('Add draft as B')).toBeDisabled();
    await seed.fill('134');
    await button('Add draft as B').click();
    await studio.getByLabel('Label for B').fill('Brisk');
    await text.fill('A different sentence.');
    await studio.getByRole('button', { name: /^Willow/ }).click();
    await button('Refresh studio status').click();
    await expect(studio.getByLabel('Label for A')).toHaveValue('Baseline');
    const load = { path: 'studio/load', body: { engine: 'design' } };
    expect(writes).toEqual([load]);
    const original = { ...piper, engine: 'design', instructions: relay, seed: 614 };
    const favorite = { ...original, instructions: tuned, seed: 134 };
    for (const letter of ['B', 'A', 'B']) await button(`Replay ${letter}`).click();
    await expect(button('Use B as draft')).toBeEnabled();
    await expect(seed).toHaveValue('1053');
    await button('Use B as draft').click();
    await expect(seed).toHaveValue('134');
    await expect(button('Use B as draft')).toHaveAttribute('aria-pressed', 'true');
    await expect(description).toHaveCount(0);
    await expect(studio).not.toContainText(tuned);
    await expect(button('Copy recipe')).toHaveCount(0);
    await expect(studio.getByRole('status').filter({ hasText: 'Saved voice' })).toContainText(
        'Uncle Fu'
    );
    expect(writes).toEqual([
        load,
        ...[favorite, original, favorite].map((preview) => ({
            path: 'studio/stream',
            body: { text: phrase, preview }
        }))
    ]);
    await button('Show description').click();
    await expect(description).toHaveValue(tuned);
    await expect(
        studio.getByRole('combobox', { name: 'Pace' }).locator('option:checked')
    ).toHaveText('Brisk');
    await button('Save voice').click();
    await expect(button('Voice saved')).toBeDisabled();
    expect(writes.at(-1)).toEqual({ path: 'studio/profile', body: favorite });
    await expect(description).toHaveCount(0);
    await expect(button('Show description')).toBeVisible();
});

test('comparison keeps five stable labels, shares a new phrase only on request and stops safely', async ({
    page
}) => {
    const privateVoice = {
        ...piper,
        engine: 'design',
        instructions: 'Private comparison description'
    };
    const { studio, button, model, writes } = await openStudio(page, privateVoice, localModels);
    const seed = studio.getByLabel('Seed', { exact: true });
    for (const [i, letter] of [...'ABCDE'].entries()) {
        await seed.fill(String(i + 50));
        await button(`Add draft as ${letter}`).click();
    }
    await seed.fill('55');
    await expect(button('Remove a variation to add another')).toBeDisabled();
    await expect(studio.getByRole('button', { name: /^Replay / })).toHaveCount(5);
    await button('Remove B').click();
    await button('Add draft as B').click();
    await studio.getByLabel('Label for B').fill('Quiet variation');
    await expect(studio).not.toContainText(privateVoice.instructions);
    await expect(studio.getByRole('combobox', { name: 'Tone' })).toHaveCount(0);
    await studio.getByLabel('Preview text').fill('Long sample');
    await button('Use current preview text for all').click();
    await button('Replay B').click();
    await expect(button('Stop B')).toBeVisible();
    await expect(button('Replay A')).toBeDisabled();
    await expect(button('Use A as draft')).toBeDisabled();
    await expect(button('Save voice')).toBeDisabled();
    await expect(model).toBeDisabled();
    await expect.poll(() => writes.length).toBe(1);
    await button('Stop B').click();
    await button('Replay D').click();
    await expect.poll(() => writes.length).toBe(2);
    await page.evaluate(() => window.dispatchEvent(new Event('tars:interrupt')));
    await expect(button('Replay D')).toBeEnabled();
    expect(writes).toEqual(
        [55, 53].map((seed) => ({
            path: 'studio/stream',
            body: { text: 'Long sample', preview: { ...privateVoice, seed } }
        }))
    );
    await expect(studio).not.toContainText(privateVoice.instructions);
    await model.selectOption('custom');
    await model.selectOption('design');
    await expect(studio.getByRole('button', { name: /^Replay / })).toHaveCount(0);
    await expect(button('Add draft as A')).toBeEnabled();
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toMatch(
        /Private comparison description|Quiet variation|Long sample/
    );
    expect(writes).toHaveLength(2);
});

test('VoiceDesign directions preserve free text, fit on mobile and never truncate a recipe', async ({
    page
}) => {
    const { studio, button, writes } = await openStudio(
        page,
        { ...piper, engine: 'design', instructions: 'A little gravel.' },
        localModels
    );
    await button('Show description').click();
    const description = studio.getByLabel('Voice description');
    const tone = studio.getByRole('combobox', { name: 'Tone', exact: true });
    await tone.selectOption({ label: 'Cool' });
    await expect(description).toHaveValue(/^A little gravel\.\nSound cool/);
    await tone.selectOption({ label: 'Bright' });
    await expect(description).toHaveValue(/^A little gravel\.\nBring a smile/);
    await tone.selectOption('');
    await expect(description).toHaveValue('A little gravel.');
    await description.fill('a'.repeat(500));
    await expect(studio.getByText('500/500')).toBeVisible();
    await expect(tone.getByRole('option', { name: 'Warm' })).toBeDisabled();
    await expect(description).toHaveValue('a'.repeat(500));
    await button('Add draft as A').click();
    for (const width of [320, 390, 1024]) {
        await page.setViewportSize({ width, height: 740 });
        expect(
            await page.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth)
        ).toBe(true);
    }
    expect(writes).toEqual([]);
});

test('CustomVoice replays a different speaker without selecting it and handles preview failure', async ({
    page
}) => {
    const uncle = { ...piper, engine: 'custom', speaker: 'uncle_fu', seed: 9 };
    const { studio, button, writes, runtime } = await openStudio(page, uncle, localModels);
    runtime.active = 'custom';
    await button('Refresh studio status').click();
    await button('Add draft as A').click();
    await studio.getByRole('button', { name: /^Ryan/ }).click();
    await button('Add draft as B').click();
    await button('Use A as draft').click();
    await expect(button('Voice saved')).toBeDisabled();
    await page.route(
        '**/v2/studio/stream',
        (r) => r.fulfill({ status: 409, json: { error: 'Model busy' } }),
        { times: 1 }
    );
    await button('Replay B').click();
    await expect(studio.getByRole('alert')).toHaveText('Model busy');
    await button('Replay B').click();
    await expect(button('Replay B')).toBeEnabled();
    await expect(studio.getByRole('alert')).toHaveCount(0);
    await expect(button('Voice saved')).toBeDisabled();
    expect(writes).toEqual([
        {
            path: 'studio/stream',
            body: { text: expect.any(String), preview: { ...piper, engine: 'custom' } }
        }
    ]);
});

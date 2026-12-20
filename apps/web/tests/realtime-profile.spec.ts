import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import type { RealtimeProfileView } from '../src/RealtimeProfile';

/** A stereo 48 kHz sine clip, as a phone recorder might produce. */
function wav(seconds: number, rate = 48000, channels = 2) {
    const frames = Math.round(seconds * rate);
    const out = Buffer.alloc(44 + frames * channels * 2);
    out.write('RIFF', 0, 'latin1');
    out.writeUInt32LE(out.length - 8, 4);
    out.write('WAVEfmt ', 8, 'latin1');
    out.writeUInt32LE(16, 16);
    out.writeUInt16LE(1, 20);
    out.writeUInt16LE(channels, 22);
    out.writeUInt32LE(rate, 24);
    out.writeUInt32LE(rate * channels * 2, 28);
    out.writeUInt16LE(channels * 2, 32);
    out.writeUInt16LE(16, 34);
    out.write('data', 36, 'latin1');
    out.writeUInt32LE(frames * channels * 2, 40);
    for (let i = 0; i < frames; i++)
        for (let c = 0; c < channels; c++)
            out.writeInt16LE(
                Math.round(9000 * Math.sin((2 * Math.PI * 220 * i) / rate)),
                44 + (i * channels + c) * 2
            );
    return out;
}

const initial: RealtimeProfileView = {
    tone: 'natural',
    accent: 'any',
    style: 'Natural tone',
    reference: null,
    previous: null,
    clips: 0,
    maxClips: 8,
    upload: null
};

async function openProfile(page: Page, start: Partial<RealtimeProfileView> = {}) {
    const state: RealtimeProfileView = { ...initial, ...start };
    const writes: { action: string; [key: string]: unknown }[] = [];
    const sizes: number[] = [];
    let failure: { status: number; error: string } | undefined;
    const fixtures: Record<string, unknown> = {
        hello: { version: 2, host: 'Haru host', fingerprint: 'test' },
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
    await page.addInitScript(() => Object.assign(window, { __TARS_MOBILE__: true }));
    await page.route('**/v2/**', (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname.slice(4);
        if (path !== 'realtime/profile') return route.fulfill({ json: fixtures[path] ?? {} });
        expect(req.method()).toBe('POST');
        sizes.push(Buffer.byteLength(req.postData() ?? ''));
        const body = req.postDataJSON();
        writes.push(body);
        if (failure)
            return route.fulfill({ status: failure.status, json: { error: failure.error } });
        switch (body.action) {
            case 'style':
                Object.assign(state, {
                    tone: body.tone,
                    accent: body.accent,
                    style: `${body.tone}`
                });
                break;
            case 'begin':
                state.upload = {
                    id: '7d9f2a52-6f0e-4d34-9a43-0a1f7c0e5b11',
                    received: 0,
                    bytes: body.bytes
                };
                break;
            case 'chunk':
                state.upload!.received += Buffer.from(body.data, 'base64').length;
                break;
            case 'commit':
                state.previous = state.reference;
                state.reference = { seconds: 4, savedAt: '2026-12-20T10:00:00.000Z' };
                state.clips++;
                state.upload = null;
                break;
            case 'cancel':
                state.upload = null;
                break;
            case 'restore':
                [state.reference, state.previous] = [state.previous, state.reference];
                break;
            case 'off':
                state.previous = state.reference;
                state.reference = null;
                break;
        }
        return route.fulfill({ json: state });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByText('Voice & touch').click();
    await page.getByText('Realtime voice', { exact: true }).click();
    const region = page.getByRole('region', { name: 'Haru voice' });
    await expect(region.getByRole('status')).toContainText(/Natural tone|natural|tone/);
    return {
        region,
        writes,
        sizes,
        fail: (status: number, error: string) => (failure = { status, error })
    };
}

test('Haru style saves only closed choices and states that accent is a hint', async ({ page }) => {
    const { region, writes } = await openProfile(page);
    await expect(region).toContainText('Style is only a hint');
    await expect(region).toContainText('next time you start Realtime');
    const save = region.getByRole('button', { name: 'Style saved' });
    await expect(save).toBeDisabled();
    await region.getByRole('combobox', { name: 'Tone' }).selectOption('calm');
    await region.getByRole('combobox', { name: 'Accent' }).selectOption('south african');
    await region.getByRole('button', { name: 'Save style' }).click();
    await expect(region.getByRole('button', { name: 'Style saved' })).toBeDisabled();
    expect(writes.filter((w) => w.action !== 'get')).toEqual([
        { action: 'style', tone: 'calm', accent: 'south african' }
    ]);
});

test('reference upload discloses retention, requires consent and sends a canonical 24 kHz mono clip in bounded chunks', async ({
    page
}) => {
    const { region, writes, sizes } = await openProfile(page);
    await expect(region).toContainText('stored only on your host, outside exports');
    await expect(region).toContainText('0 of 8 clips saved');
    await expect(region).toContainText('never deletes saved clips automatically');
    await expect(region).toContainText('may sound different');
    const save = region.getByRole('button', { name: 'Save reference clip' });
    await region.getByLabel('Reference clip file').setInputFiles({
        name: 'me.wav',
        mimeType: 'audio/wav',
        buffer: wav(4)
    });
    await expect(save).toBeDisabled();
    await region
        .getByLabel('Exact words spoken in the clip')
        .fill('  The blue notebook is on your desk. ');
    await expect(save).toBeDisabled();
    await region.getByRole('switch', { name: /I have the right to use this voice/ }).click();
    await save.click();
    await expect(region.getByRole('status')).toContainText('4 s reference clip saved');

    const begin = writes.find((w) => w.action === 'begin')!;
    expect(begin).toMatchObject({
        consent: true,
        transcript: 'The blue notebook is on your desk.'
    });
    const chunks = writes.filter((w) => w.action === 'chunk');
    let offset = 0;
    const parts = chunks.map((c) => {
        expect(c.upload).toBe('7d9f2a52-6f0e-4d34-9a43-0a1f7c0e5b11');
        expect(c.offset).toBe(offset);
        const data = Buffer.from(c.data as string, 'base64');
        expect(data.length).toBeLessThanOrEqual(32 * 1024);
        offset += data.length;
        return data;
    });
    const clip = Buffer.concat(parts);
    expect(clip.length).toBe(begin.bytes);
    expect(createHash('sha256').update(clip).digest('hex')).toBe(begin.sha256);
    expect(clip.toString('latin1', 0, 4)).toBe('RIFF');
    expect(clip.readUInt32LE(4)).toBe(clip.length - 8);
    expect(clip.toString('latin1', 8, 16)).toBe('WAVEfmt ');
    expect([
        clip.readUInt16LE(20),
        clip.readUInt16LE(22),
        clip.readUInt32LE(24),
        clip.readUInt16LE(34)
    ]).toEqual([1, 1, 24000, 16]);
    expect(clip.readUInt32LE(40)).toBe(clip.length - 44);
    expect(Math.abs(clip.length - 44 - 4 * 24000 * 2)).toBeLessThanOrEqual(4);
    let peak = 0;
    for (let at = 44; at < clip.length; at += 2)
        peak = Math.max(peak, Math.abs(clip.readInt16LE(at)));
    expect(peak).toBeGreaterThan(8000);
    expect(writes.at(-1)).toEqual({
        action: 'commit',
        upload: '7d9f2a52-6f0e-4d34-9a43-0a1f7c0e5b11'
    });
    expect(Math.max(...sizes)).toBeLessThan(64 * 1024);
    // Consent is per upload.
    await expect(region.getByRole('switch', { name: /I have the right/ })).toHaveAttribute(
        'aria-checked',
        'false'
    );
});

test('clips outside 3–30 seconds are refused before anything is uploaded', async ({ page }) => {
    const { region, writes } = await openProfile(page);
    await region.getByLabel('Reference clip file').setInputFiles({
        name: 'short.wav',
        mimeType: 'audio/wav',
        buffer: wav(2)
    });
    await region.getByLabel('Exact words spoken in the clip').fill('Hi there.');
    await region.getByRole('switch', { name: /I have the right/ }).click();
    await region.getByRole('button', { name: 'Save reference clip' }).click();
    await expect(region.getByRole('alert')).toContainText('between 3 and 30 seconds');
    expect(writes.some((w) => w.action === 'begin' || w.action === 'chunk')).toBe(false);
});

test('host refusals are shown and the unfinished upload is cancelled', async ({ page }) => {
    const { region, writes, fail } = await openProfile(page);
    await region.getByLabel('Reference clip file').setInputFiles({
        name: 'me.wav',
        mimeType: 'audio/wav',
        buffer: wav(3.5)
    });
    await region.getByLabel('Exact words spoken in the clip').fill('Hello.');
    await region.getByRole('switch', { name: /I have the right/ }).click();
    fail(400, 'Remove sensitive data from the transcript.');
    await region.getByRole('button', { name: 'Save reference clip' }).click();
    await expect(region.getByRole('alert')).toContainText('Remove sensitive data');
    await expect.poll(() => writes.at(-1)?.action).toBe('cancel');
});

test('previous clip and stop-using never delete, and the limit is honest', async ({ page }) => {
    const saved = { seconds: 6, savedAt: '2026-12-01T10:00:00.000Z' };
    const old = { seconds: 9, savedAt: '2026-11-01T10:00:00.000Z' };
    const { region, writes } = await openProfile(page, {
        reference: saved,
        previous: old,
        clips: 8
    });
    await expect(region.getByRole('status')).toContainText('6 s reference clip');
    await expect(region).toContainText('clip limit is reached');
    await expect(region.getByLabel('Reference clip file')).toHaveCount(0);
    await region.getByRole('button', { name: 'Switch to previous clip' }).click();
    await expect(region.getByRole('status')).toContainText('9 s reference clip');
    await region.getByRole('button', { name: 'Stop using clip' }).click();
    await expect(region.getByRole('status')).toContainText('No reference clip');
    await expect(region).toContainText('may sound different');
    await expect(region.getByRole('button', { name: 'Use previous clip' })).toBeVisible();
    expect(writes.map((w) => w.action)).toEqual(['get', 'restore', 'off']);
    expect(JSON.stringify(writes)).not.toMatch(/delete|remove/i);
});

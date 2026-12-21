import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
    chmodSync,
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    intelligence,
    intelligenceCli,
    intelligenceRequest,
    type Evaluation,
    type Intelligence,
    type Scenario
} from '../../realtime/intelligence.js';

const homes: string[] = [];
function newHome() {
    const home = mkdtempSync(join(tmpdir(), 'tars-intelligence-'));
    homes.push(home);
    return home;
}
afterEach(() => {
    vi.restoreAllMocks();
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
const directions = 'Private synthetic preferences.';
const evaluation: Evaluation = {
    cases: 500,
    correct: 400,
    unsafe: 0,
    p95Ms: 900,
    summary: 'Synthetic cases only.'
};
const balanced: Intelligence = {
    preset: 'Balanced',
    instructions: '',
    temperature: 0.4,
    toolTemperature: 0,
    topP: 0.9,
    topK: 40,
    thinking: 'off',
    context: 4096,
    history: 'recent',
    maxTokens: 120,
    tools: ['capabilities', 'calendar', 'workers', 'skills', 'memory', 'mail_headers'],
    automatic: true,
    core: 'adaptive',
    endpoint: 'fixed'
};
function setup() {
    const home = newHome();
    const signal = new AbortController().signal;
    const test = vi.fn(
        async (_settings: Intelligence, _scenario: Scenario, _signal: AbortSignal) => ({
            decision: 'capabilities',
            expected: 'capabilities',
            passed: true,
            elapsedMs: 32
        })
    );
    const call = (method: string, body?: unknown) =>
        intelligenceRequest(home, method, body, signal, test, evaluation);
    const status = async (operation = call('GET')) => {
        const result = await operation;
        if ('settings' in result) return result;
        throw new Error('Expected settings response');
    };
    const save = async (settings: Intelligence, revision?: string) =>
        status(
            call('POST', {
                action: 'save',
                revision: revision ?? (await status()).revision,
                settings
            })
        );
    const restore = async (target: string, revision?: string) =>
        status(
            call('POST', {
                action: 'restore',
                revision: revision ?? (await status()).revision,
                target
            })
        );
    const path = join(home, 'voice', 'intelligence');
    const file = join(path, 'versions.secret.json');
    return { home, signal, test, call, status, save, restore, path, file };
}

describe('Live Intelligence settings', () => {
    it('returns complete independent preset defaults without touching disk or running a test', async () => {
        const { home, status, path, test } = setup();
        const response = await status();
        expect(response).toEqual({
            coreFirst: true,
            revision: 'default',
            settings: balanced,
            presets: {
                Fast: {
                    ...balanced,
                    preset: 'Fast',
                    temperature: 0.4,
                    topP: 0.9,
                    topK: 40,
                    maxTokens: 80,
                    core: 'off'
                },
                Balanced: balanced,
                Thoughtful: {
                    ...balanced,
                    preset: 'Thoughtful',
                    temperature: 0.5,
                    context: 16384,
                    history: 'hybrid',
                    thinking: 'adaptive',
                    maxTokens: 240,
                    endpoint: 'adaptive'
                }
            },
            versions: [],
            evaluation
        });
        response.presets.Fast.tools.length = 0;
        response.settings.instructions = directions;
        expect(intelligence(home)).toEqual(balanced);
        expect((await status()).presets.Fast.tools).toEqual(balanced.tools);
        expect(existsSync(path)).toBe(false);
        expect(test).not.toHaveBeenCalled();
    });

    it('durably saves settings, rejects stale revisions and restores a previous snapshot as a new revision', async () => {
        const { home, path, file, status, save, restore, test } = setup();
        const initial = await status();
        const settings = {
            ...balanced,
            preset: 'Custom',
            instructions: directions,
            tools: [],
            automatic: false
        } as const;
        const changed = await save({ ...settings, tools: [] }, initial.revision);
        expect(changed.revision).not.toBe(initial.revision);
        expect(changed.versions).toEqual([{ revision: initial.revision, at: 0 }]);
        expect(statSync(path).mode & 0o777).toBe(0o700);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(intelligence(home)).toEqual(settings);
        await expect(save(balanced, initial.revision)).rejects.toMatchObject({ status: 409 });
        await expect(restore(initial.revision, initial.revision)).rejects.toMatchObject({
            status: 409
        });
        await expect(restore('not-a-version')).rejects.toMatchObject({ status: 404 });
        await expect(restore(changed.revision)).rejects.toMatchObject({ status: 404 });
        const restored = await restore(initial.revision, changed.revision);
        expect(restored.revision).not.toBe(initial.revision);
        expect(restored.revision).not.toBe(changed.revision);
        expect(restored.settings).toEqual(balanced);
        expect(restored.versions[0]).toEqual({
            revision: changed.revision,
            at: expect.any(Number)
        });
        expect(JSON.stringify(restored.versions)).not.toContain(directions);
        expect((await restore(changed.revision)).settings).toEqual(settings);
        expect(test).not.toHaveBeenCalled();
    });

    it('bounds history and storage at maximum encoded settings size', async () => {
        const { save, restore, file } = setup();
        let view = await save({ ...balanced, instructions: '\u0001'.repeat(800) });
        for (let index = 1; index <= 12; index++) {
            view = await save({ ...view.settings, maxTokens: 100 + index }, view.revision);
        }
        expect(view.versions).toHaveLength(10);
        expect(new Set(view.versions.map((entry) => entry.revision)).size).toBe(10);
        expect(statSync(file).size).toBeLessThan(64 * 1024);
        expect(await restore(view.versions[9].revision)).toMatchObject({
            settings: { maxTokens: 102 }
        });
        await expect(restore('default')).rejects.toMatchObject({ status: 404 });
    });

    it('closes methods, request fields, tools, enums and numeric bounds', async () => {
        const { test, call, path } = setup();
        await expect(call('PUT')).rejects.toMatchObject({ status: 405 });
        await expect(call('GET', {})).rejects.toMatchObject({ status: 400 });
        const valid = { action: 'save', revision: 'default', settings: balanced };
        for (const invalid of [
            { preset: 'Slow' },
            { instructions: 'x'.repeat(801) },
            { temperature: 1.21 },
            { temperature: NaN },
            { toolTemperature: -0.1 },
            { topP: 0.09 },
            { topK: 64.5 },
            { topK: 101 },
            { context: '4096' },
            { context: 65536 },
            { thinking: 'more' },
            { history: 'all' },
            { maxTokens: 39 },
            { maxTokens: 513 },
            { tools: ['send_mail'] },
            { tools: ['calendar', 'calendar'] },
            { automatic: 1 },
            { core: true },
            { endpoint: 'remote' },
            { pauseMs: 500 },
            { unknown: directions }
        ]) {
            await expect(
                call('POST', { ...valid, settings: { ...balanced, ...invalid } })
            ).rejects.toMatchObject({ status: 400 });
        }
        for (const body of [
            null,
            { ...valid, endpoint: 'http://127.0.0.1' },
            { ...valid, revision: undefined },
            { ...valid, settings: {} },
            { action: 'test', settings: balanced, scenario: 'user input' },
            { action: 'test', settings: balanced, scenario: 'chat', prompt: directions },
            { action: 'restore', revision: 'default', target: 'default', path: '/tmp' }
        ]) {
            await expect(call('POST', body)).rejects.toMatchObject({ status: 400 });
        }
        expect(test).not.toHaveBeenCalled();
        expect(existsSync(path)).toBe(false);
    });

    it('runs only the requested synthetic test without saving and drops failed or cancelled results', async () => {
        const { home, signal, test, call, path } = setup();
        const settings = { ...balanced, instructions: directions };
        const body = { action: 'test', settings, scenario: 'followup' };
        expect(await call('POST', body)).toEqual({
            decision: 'capabilities',
            expected: 'capabilities',
            passed: true,
            elapsedMs: 32
        });
        expect(test).toHaveBeenCalledExactlyOnceWith(settings, 'followup', signal);
        expect(existsSync(path)).toBe(false);
        test.mockRejectedValueOnce(new Error(directions));
        await expect(call('POST', body)).rejects.toMatchObject({
            status: 503,
            message: 'Live Intelligence test unavailable.'
        });
        test.mockResolvedValueOnce({
            decision: 'chat',
            expected: 'chat',
            passed: true,
            elapsedMs: -5
        });
        await expect(call('POST', body)).rejects.toMatchObject({ status: 503 });
        test.mockClear();
        await expect(
            intelligenceRequest(home, 'POST', body, AbortSignal.abort(), test)
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(test).not.toHaveBeenCalled();
        const controller = new AbortController();
        test.mockImplementationOnce(async () => {
            controller.abort();
            return { decision: 'chat', expected: 'chat', passed: true, elapsedMs: 2 };
        });
        await expect(
            intelligenceRequest(home, 'POST', body, controller.signal, test)
        ).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('fails closed on corrupt, oversized, non-private, symbolic and hard-linked store files', async () => {
        const { home, file, save, call } = setup();
        const { revision } = await save(balanced);
        const pristine = readFileSync(file);
        const rejectStore = async () => {
            await expect(call('GET')).rejects.toMatchObject({
                status: 503,
                message: 'Live Intelligence settings are unavailable.'
            });
            await expect(save(balanced, revision)).rejects.toMatchObject({ status: 503 });
            expect(() => intelligence(home)).toThrow('Live Intelligence settings are unavailable.');
        };
        writeFileSync(file, `{ "instructions": "${directions}"`);
        await rejectStore();
        expect(readFileSync(file, 'utf8')).toContain(directions);
        writeFileSync(file, '{}');
        await rejectStore();
        writeFileSync(file, Buffer.alloc(65537));
        await rejectStore();
        writeFileSync(file, pristine);
        chmodSync(file, 0o644);
        await rejectStore();
        chmodSync(file, 0o600);
        const outside = join(newHome(), 'outside');
        linkSync(file, outside);
        await rejectStore();
        rmSync(file);
        symlinkSync(outside, file);
        await rejectStore();
        expect(readFileSync(outside)).toEqual(pristine);
        rmSync(outside);
        await rejectStore();
    });

    it('refuses directory escapes and existing non-private store directories', async () => {
        const { home, path, save, call } = setup();
        const outside = newHome();
        const alternateHome = join(newHome(), 'symlink');
        symlinkSync(home, alternateHome);
        expect(() => intelligence(join(alternateHome, 'child'))).toThrow(
            'Live Intelligence settings are unavailable.'
        );
        symlinkSync(outside, join(home, 'voice'));
        await expect(save(balanced, 'default')).rejects.toMatchObject({ status: 503 });
        await expect(call('GET')).rejects.toMatchObject({ status: 503 });
        expect(existsSync(join(outside, 'intelligence'))).toBe(false);
        rmSync(join(home, 'voice'));
        mkdirSync(path, { recursive: true });
        chmodSync(path, 0o755);
        await expect(save(balanced, 'default')).rejects.toMatchObject({ status: 503 });
        await expect(call('GET')).rejects.toMatchObject({ status: 503 });
    });

    it('does not write across processes while the store is locked and recovers on process exit', async () => {
        const { file, path, status, save } = setup();
        const original = await save(balanced);
        const bytes = readFileSync(file);
        const holder = spawn(
            '/usr/bin/flock',
            [
                '--no-fork',
                path,
                process.execPath,
                '-e',
                "console.log('locked'); setInterval(() => {}, 1000)"
            ],
            { stdio: ['ignore', 'pipe', 'ignore'] }
        );
        const closed = once(holder, 'exit');
        try {
            const ready = await Promise.race([
                once(holder.stdout, 'data').then(([chunk]) => String(chunk)),
                closed.then(([code]) => `lock helper exited with ${code}`)
            ]);
            expect(ready).toBe('locked\n');
            await expect(
                save({ ...balanced, instructions: directions }, original.revision)
            ).rejects.toMatchObject({ status: 409 });
            expect(readFileSync(file)).toEqual(bytes);
            expect((await status()).revision).toBe(original.revision);
        } finally {
            holder.kill('SIGKILL');
            await closed;
        }
        expect(
            (await save({ ...balanced, instructions: directions }, original.revision)).settings
                .instructions
        ).toBe(directions);
    });
});

describe('tars voice intelligence CLI', () => {
    it('reads config only on bounded stdin and omits private instructions from status', async () => {
        const { home, status, test } = setup();
        const cli = (args: string[]) => intelligenceCli(home, args, test, evaluation);
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const stdin = (chunk: string) =>
            vi
                .spyOn(process, 'stdin', 'get')
                .mockReturnValue(Readable.from([chunk]) as typeof process.stdin);
        const { revision } = await status();
        const settings = { ...balanced, instructions: directions };
        await expect(cli(['config', revision, JSON.stringify(settings)])).rejects.toMatchObject({
            status: 400
        });
        stdin(directions);
        await expect(cli(['config', revision])).rejects.toMatchObject({
            status: 400,
            message: 'Check Live Intelligence options.'
        });
        stdin(' '.repeat(8193));
        await expect(cli(['config', revision])).rejects.toMatchObject({ status: 400 });
        stdin(JSON.stringify(settings));
        expect(await cli(['config', revision])).toBe(0);
        expect(intelligence(home)).toEqual(settings);
        stdin(JSON.stringify(balanced));
        await expect(cli(['config', revision])).rejects.toMatchObject({ status: 409 });
        expect(await cli([])).toBe(0);
        const output = log.mock.lastCall?.[0] as string;
        expect(output).not.toContain(directions);
        expect(JSON.parse(output)).toMatchObject({ evaluation, settings: { preset: 'Balanced' } });
        expect(JSON.parse(output).settings).not.toHaveProperty('instructions');
        expect(test).not.toHaveBeenCalled();
    });

    it('applies a named preset without changing permissions, instructions or explicit core off, and supports synthetic tests and restore', async () => {
        const { home, save, test } = setup();
        const protectedSettings = {
            tools: ['calendar'] as Intelligence['tools'],
            automatic: false,
            core: 'off' as const,
            instructions: directions
        };
        const saved = await save({ ...balanced, ...protectedSettings });
        const cli = (args: string[]) => intelligenceCli(home, args, test);
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        expect(await cli(['preset', 'Thoughtful'])).toBe(0);
        expect(intelligence(home)).toMatchObject({
            preset: 'Thoughtful',
            history: 'hybrid',
            ...protectedSettings
        });
        expect(test).not.toHaveBeenCalled();
        expect(await cli(['test', 'calendar'])).toBe(0);
        expect(test).toHaveBeenCalledExactlyOnceWith(
            intelligence(home),
            'calendar',
            expect.any(AbortSignal)
        );
        test.mockResolvedValueOnce({
            decision: 'chat',
            expected: 'calendar',
            passed: false,
            elapsedMs: 1
        });
        expect(await cli(['test', 'calendar'])).toBe(1);
        expect(await cli(['restore', saved.revision])).toBe(0);
        expect(intelligence(home)).toEqual(saved.settings);
        expect(log.mock.calls.flat().join('\n')).not.toContain(directions);
    });
});

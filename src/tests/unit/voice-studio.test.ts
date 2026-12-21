import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceStudio } from '../../voice/studio.js';
import {
    fallbackProfile,
    SpeechRegistry,
    type RuntimeState,
    type SpeechRuntime
} from '../../voice/runtime.js';
import { gufoRequest, gufoRuntime } from '../../voice/gufo-runtime.js';

const homes: string[] = [];
afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
function setup() {
    const home = mkdtempSync(join(tmpdir(), 'tars-studio-'));
    homes.push(home);
    const state: RuntimeState = {
        active: null,
        installed: [],
        busy: false,
        failed: false,
        supported: true,
        availableMiB: 20000,
        message: ''
    };
    const manage = vi.fn<SpeechRuntime['manage']>(async (_home, action, model) => {
        if (action === 'install' && model) state.installed.push(model);
        if (action === 'load' && model) state.active = model === 'piper' ? null : model;
        return { ...state };
    });
    const fake: SpeechRuntime = {
        name: 'Test synth',
        models: [
            {
                id: 'alternate',
                label: 'Local',
                description: 'Synthetic',
                controls: ['instructions'],
                speakers: []
            }
        ],
        manage,
        async *render(_home, profile) {
            expect(profile.engine).toBe('alternate');
            yield Buffer.alloc(960);
            yield Buffer.alloc(47040);
        }
    };
    const registry = new SpeechRegistry([fake]);
    const studio = new VoiceStudio(home, registry);
    const signal = new AbortController().signal;
    const profile = {
        ...fallbackProfile,
        engine: 'alternate',
        instructions: 'Calm, low and unhurried.'
    };
    return { state, studio, signal, home, profile, registry, manage, fake };
}

describe('local voice providers', () => {
    it('supports another runtime without changing the gateway and persists only a saved voice', async () => {
        const { studio, home, signal, profile, registry } = setup();
        expect((await studio.status()).profile.engine).toBe('piper');
        await studio.command('install', { engine: 'alternate', consent: true }, signal);
        await studio.command('load', { engine: 'alternate' }, signal);
        const chunks = [];
        for await (const chunk of studio.render('hello', profile, signal)) chunks.push(chunk);
        expect(chunks).toHaveLength(2);
        expect((await studio.status()).streaming).toBe(false);
        await studio.command('profile', profile, signal);
        expect(statSync(join(home, 'voice/studio/profile.json')).mode & 0o777).toBe(0o600);
        const restart = new VoiceStudio(home, registry);
        expect(await restart.status()).toMatchObject({ profile, streaming: true });
        expect((await restart.command('test', {}, signal)).lastTest?.audioMs).toBe(1000);
        expect((await restart.command('load', { engine: 'piper' }, signal)).streaming).toBe(false);
        expect((await restart.status()).profile).toEqual(profile);
    });
    it('resumes only saved, installed voices and respects explicit unload after restart', async () => {
        const { studio, home, signal, profile, registry, state } = setup();
        await studio.command('install', { engine: 'alternate', consent: true }, signal);
        await studio.command('load', { engine: 'alternate' }, signal);
        await studio.command('profile', profile, signal);
        state.active = null;
        const restart = new VoiceStudio(home, registry);
        await restart.restore();
        expect(state.active).toBe('alternate');
        await restart.command('load', { engine: 'piper' }, signal);
        await new VoiceStudio(home, registry).restore();
        expect(state.active).toBeNull();
    });
    it('unloads a managed runtime even when it can no longer synthesize', async () => {
        const { studio, state, manage, home, signal } = setup();
        Object.assign(state, { supported: false, canUnload: true, failed: true });
        expect((await studio.status()).runtime.canUnload).toBe(true);
        manage
            .mockResolvedValueOnce({ ...state })
            .mockResolvedValueOnce({ ...state, failed: false, busy: true });
        await studio.command('load', { engine: 'piper' }, signal);
        expect(manage).toHaveBeenCalledWith(home, 'load', 'piper');
    });
    it('rejects model injection, unsupported controls, missing consent and unloaded models', async () => {
        const { studio, signal, profile, manage, fake } = setup();
        expect(() => new SpeechRegistry([fake, fake])).toThrow();
        await expect(studio.command('install', { engine: 'alternate' }, signal)).rejects.toThrow();
        await expect(
            studio.command(
                'install',
                { engine: 'alternate', consent: true, endpoint: 'https://example.com' },
                signal
            )
        ).rejects.toThrow();
        await expect(studio.command('load', { engine: '/tmp/bad' }, signal)).rejects.toThrow();
        await expect(
            studio.command('profile', { ...profile, instructions: '' }, signal)
        ).rejects.toThrow();
        expect(manage).not.toHaveBeenCalled();
        await expect(studio.command('profile', profile, signal)).rejects.toThrow();
        await expect(studio.render('text', profile, signal).next()).rejects.toThrow();
        await expect(
            studio.command('load', { engine: 'alternate' }, AbortSignal.abort())
        ).rejects.toThrow();
    });
    it('separates narration text, voice design instructions, and preset voice selection', () => {
        const registry = new SpeechRegistry([gufoRuntime]);
        const custom = registry.validate({
            ...fallbackProfile,
            engine: 'custom',
            instructions: 'not a task'
        });
        expect(gufoRequest(custom, 'Read me')).toMatchObject({
            voice: 'ryan',
            input: 'Read me',
            response_format: 'pcm'
        });
        expect(gufoRequest(custom, 'Read me')).not.toHaveProperty('instructions');
        const design = registry.validate({
            ...fallbackProfile,
            engine: 'design',
            instructions: 'Kind and bright.'
        });
        expect(gufoRequest(design, 'Read me')).toMatchObject({
            instructions: 'Kind and bright.',
            input: 'Read me'
        });
        expect(gufoRequest(design, 'Read me')).not.toHaveProperty('voice');
        const reference = registry.validate({
            ...fallbackProfile,
            engine: 'base',
            speaker: 'local'
        });
        expect(gufoRequest(reference, 'Test')).toMatchObject({ voice: 'local', input: 'Test' });
        expect(gufoRequest(reference, 'Test')).not.toHaveProperty('reference_audio');
        expect(() => registry.validate({ ...reference, speaker: 'ryan' })).toThrow();
        expect(() => registry.validate({ ...custom, speaker: 'unknown' })).toThrow();
    });
});

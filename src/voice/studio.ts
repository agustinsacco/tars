import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { GatewayError } from '../gateway/gateway-types.js';
import { DLPService } from '../utils/dlp-service.js';
import { gufoRuntime } from './gufo-runtime.js';
import {
    fallbackProfile,
    SpeechRegistry,
    type RuntimeState,
    type SpeechProfile
} from './runtime.js';

const unavailable: RuntimeState = {
    supported: false,
    installed: [],
    active: null,
    busy: false,
    failed: true,
    message:
        'This runtime is unavailable. Check the host prerequisites. CPU speech remains separate.',
    availableMiB: 0
};
const benchmark = z.strictObject({
    firstMs: z.number().nonnegative(),
    totalMs: z.number().nonnegative(),
    audioMs: z.number().positive()
});
const model = z.strictObject({ engine: z.string() });
const defaults = 'A calm, clear English speaker. Warm, dry humor and a measured pace.';
const registry = new SpeechRegistry([gufoRuntime]);

export class VoiceStudio {
    private readonly directory: string;
    constructor(
        private readonly home: string,
        private readonly models = registry
    ) {
        this.directory = join(home, 'voice', 'studio');
    }
    private read(file: string): unknown {
        try {
            return JSON.parse(readFileSync(join(this.directory, file), 'utf8'));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw error;
        }
    }
    private save(file: string, data: unknown) {
        mkdirSync(this.directory, { mode: 0o700, recursive: true });
        const temp = join(this.directory, randomUUID() + '.tmp');
        writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx', flush: true });
        renameSync(temp, join(this.directory, file));
    }
    private profile(): SpeechProfile {
        return this.models.validate(this.read('profile.json') ?? fallbackProfile);
    }
    private async states() {
        return Promise.all(
            this.models.runtimes.map(async (provider) => {
                const state = await provider.manage(this.home, 'status').catch(() => unavailable);
                return { provider, state };
            })
        );
    }
    /** Only a saved, previously loaded model may resume. Starting TARS never installs files. */
    async restore() {
        const { engine } = this.profile();
        if (engine === 'piper' || this.read('resume.json') !== engine) return;
        const provider = this.models.provider(engine);
        const state = await provider.manage(this.home, 'status');
        if (state.supported && !state.busy && !state.active && state.installed.includes(engine))
            await provider.manage(this.home, 'load', engine);
    }
    async status() {
        const profile = this.profile();
        const states = await this.states();
        const current =
            states.find((s) => s.state.busy) ??
            states.find((s) => s.state.active === profile.engine) ??
            states.find((s) => s.state.active) ??
            states.find((s) => s.state.supported) ??
            states[0];
        const state = current?.state ?? unavailable;
        const runtime = {
            ...state,
            canUnload: states.some(({ state }) => state.active || state.canUnload),
            installed: states.flatMap((s) => s.state.installed)
        };
        const lastTest = runtime.active
            ? benchmark.safeParse(this.read(`test-${runtime.active}.json`)).data
            : undefined;
        return {
            profile,
            catalog: this.models.catalog,
            streaming: !!runtime.active && !runtime.busy && runtime.active === profile.engine,
            runtime,
            lastTest
        };
    }
    async *render(text: string, preview: unknown, signal: AbortSignal) {
        signal.throwIfAborted();
        const profile = preview === undefined ? this.profile() : this.models.validate(preview);
        const provider = this.models.provider(profile.engine);
        const state = await provider.manage(this.home, 'status');
        if (state.busy || state.active !== profile.engine)
            throw new GatewayError(409, 'Load this model before speaking.');
        signal.throwIfAborted();
        yield* provider.render(this.home, profile, text, signal);
    }
    async command(action: string, body: unknown, signal: AbortSignal) {
        signal.throwIfAborted();
        switch (action) {
            case 'install':
            case 'load': {
                const { engine } = (
                    action === 'install' ? model.extend({ consent: z.literal(true) }) : model
                ).parse(body);
                if (action === 'load' && engine === 'piper') {
                    const states = await this.states();
                    signal.throwIfAborted();
                    if (states.some(({ state }) => state.busy))
                        throw new GatewayError(
                            409,
                            'Wait for the current voice operation to finish.'
                        );
                    this.save('resume.json', null);
                    for (const { provider, state } of states) {
                        signal.throwIfAborted();
                        if (state.active || state.canUnload) {
                            const result = await provider.manage(this.home, action, engine);
                            if (result.failed)
                                throw new GatewayError(
                                    409,
                                    result.message || 'Could not unload voice.'
                                );
                        }
                    }
                } else {
                    const provider = this.models.provider(engine);
                    const result = await provider.manage(this.home, action, engine);
                    if (action === 'load' && !result.failed && this.profile().engine === engine)
                        this.save('resume.json', engine);
                    if (!result.supported || result.failed)
                        throw new GatewayError(409, result.message || 'Speech operation failed.');
                }
                break;
            }
            case 'profile': {
                const profile = this.models.validate(body);
                if (DLPService.scrub(profile.instructions) !== profile.instructions)
                    throw new GatewayError(
                        400,
                        'Remove sensitive data from the voice description.'
                    );
                if (profile.engine !== 'piper') {
                    const state = await this.models
                        .provider(profile.engine)
                        .manage(this.home, 'status');
                    if (state.busy || state.active !== profile.engine)
                        throw new GatewayError(409, 'Load the selected voice before saving.');
                }
                signal.throwIfAborted();
                this.save('profile.json', profile);
                this.save('resume.json', profile.engine);
                break;
            }
            case 'test': {
                z.strictObject({}).parse(body);
                const { runtime, profile } = await this.status();
                if (!runtime.active || runtime.busy)
                    throw new GatewayError(409, 'Load a voice before testing.');
                const input =
                    runtime.active === profile.engine
                        ? profile
                        : {
                              ...fallbackProfile,
                              engine: runtime.active,
                              speaker:
                                  this.models.catalog.find((m) => m.id === runtime.active)
                                      ?.speakers[0] ?? fallbackProfile.speaker,
                              instructions: defaults
                          };
                const start = performance.now();
                let firstMs: number | undefined,
                    size = 0;
                const timeout = AbortSignal.any([signal, AbortSignal.timeout(14000)]);
                for await (const chunk of this.render(
                    'The blue notebook is on your desk.',
                    input,
                    timeout
                )) {
                    if (chunk.length) firstMs ??= Math.round(performance.now() - start);
                    size += chunk.length;
                    if (size > 1440000) throw Error('Sample too long');
                }
                if (firstMs === undefined || size < 4800 || size % 2) throw Error('Invalid sample');
                signal.throwIfAborted();
                this.save(`test-${runtime.active}.json`, {
                    firstMs,
                    totalMs: Math.round(performance.now() - start),
                    audioMs: Math.round(size / 48)
                });
                break;
            }
            default:
                throw new GatewayError(404, 'Unknown voice operation.');
        }
        return this.status();
    }
}

export async function runStudioCli(home: string, args: string[]) {
    const studio = new VoiceStudio(home);
    const [action = 'status', engine, option, seed] = args;
    const signal = AbortSignal.timeout(30000);
    try {
        let result;
        if (action === 'status' && args.length <= 1) result = await studio.status();
        else if (action === 'test' && args.length === 1)
            result = await studio.command(action, {}, signal);
        else if (action === 'install' && args.length === 3 && option === '--yes')
            result = await studio.command(action, { engine, consent: true }, signal);
        else if (action === 'load' && args.length === 2)
            result = await studio.command(action, { engine }, signal);
        else if (action === 'use' && engine && args.length <= 4) {
            const selected = (await studio.status()).catalog.find((m) => m.id === engine);
            if (!selected) throw Error('Unknown model');
            const profile = { ...fallbackProfile, engine, seed: Number(seed ?? 42) };
            if (selected.controls.includes('instructions')) profile.instructions = option ?? '';
            else if (selected.controls.includes('speaker'))
                profile.speaker = option ?? selected.speakers[0] ?? fallbackProfile.speaker;
            else if (option) throw Error('Invalid parameter');
            result = await studio.command('profile', profile, signal);
        } else {
            console.error(
                'tars voice studio status | install <model> --yes | load <model> | use <model> [speaker or description] [seed] | test'
            );
            return 1;
        }
        console.log(JSON.stringify(result, null, 2));
        return result.runtime.failed && action !== 'status' ? 1 : 0;
    } catch (error) {
        console.error(
            error instanceof GatewayError
                ? error.message
                : 'Check the model, arguments and host with tars voice studio status.'
        );
        return 1;
    }
}

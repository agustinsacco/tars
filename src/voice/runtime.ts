import { z } from 'zod';

/** Stable, provider-independent model IDs are saved, not executable names, URLs or host paths. */
export const profileInput = z.strictObject({
    engine: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    speaker: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    instructions: z
        .string()
        .trim()
        .max(500)
        .refine((s) => !s.includes('\0')),
    seed: z.number().int().positive().max(2147483647)
});
export type SpeechProfile = z.infer<typeof profileInput>;
export interface SpeechModel {
    id: string;
    label: string;
    description: string;
    controls: readonly ('speaker' | 'instructions' | 'seed')[];
    speakers: readonly string[];
}
export interface RuntimeState {
    supported: boolean;
    canUnload?: boolean;
    installed: string[];
    active: string | null;
    busy: boolean;
    failed: boolean;
    message: string;
    availableMiB: number;
}
export type RuntimeAction = 'status' | 'load' | 'install';
/** Trusted host adapters only. Synthesis yields 24 kHz mono signed 16-bit little-endian PCM. */
export interface SpeechRuntime {
    readonly name: string;
    readonly models: readonly SpeechModel[];
    manage(home: string, action: RuntimeAction, model?: string): Promise<RuntimeState>;
    render(
        home: string,
        profile: SpeechProfile,
        text: string,
        signal: AbortSignal
    ): AsyncIterable<Buffer>;
}

export const fallbackProfile: SpeechProfile = {
    engine: 'piper',
    speaker: 'ryan',
    instructions: '',
    seed: 42
};
const fallback = {
    id: 'piper',
    label: 'Piper',
    runtime: 'Local speech service',
    description: 'CPU fallback. Uses the voice installed on this host.',
    controls: [],
    speakers: []
};

/** Provider discovery is explicit. A client cannot supply an executable, endpoint or module. */
export class SpeechRegistry {
    private readonly providers = new Map<string, SpeechRuntime>();
    readonly catalog: (SpeechModel & { runtime: string })[] = [fallback];
    constructor(readonly runtimes: readonly SpeechRuntime[]) {
        for (const runtime of runtimes) {
            for (const model of runtime.models) {
                if (model.id === fallback.id || this.providers.has(model.id))
                    throw Error('Duplicate speech model');
                this.providers.set(model.id, runtime);
                this.catalog.push({ ...model, runtime: runtime.name });
            }
        }
    }
    provider(id: string) {
        const runtime = this.providers.get(id);
        if (!runtime) throw Error('Unknown synthesis runtime');
        return runtime;
    }
    validate(value: unknown): SpeechProfile {
        const input = profileInput.parse(value);
        const model = this.catalog.find((m) => m.id === input.engine);
        if (!model) throw Error('Unknown speech model');
        if (model.controls.includes('instructions') && !input.instructions)
            throw Error('Describe the voice');
        if (model.controls.includes('speaker') && !model.speakers.includes(input.speaker))
            throw Error('Unknown speaker');
        return {
            ...input,
            instructions: model.controls.includes('instructions') ? input.instructions : '',
            speaker: model.controls.includes('speaker') ? input.speaker : fallbackProfile.speaker
        };
    }
}

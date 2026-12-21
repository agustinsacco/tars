import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

// The operator owns the network boundary. Never accept listener settings via PATCH.
const Origin = z
    .string()
    .max(512)
    .transform((raw, ctx) => {
        const url = URL.parse(raw);
        if (
            !url ||
            url.protocol !== 'https:' ||
            url.pathname !== '/' ||
            url.username ||
            url.password ||
            url.search ||
            url.hash
        ) {
            ctx.addIssue({
                code: 'custom',
                message: 'Use the private HTTPS origin only, without a path or credentials.'
            });
            return z.NEVER;
        }
        return url.origin;
    });
const Listener = z.strictObject({
    origin: Origin,
    port: z.number().int().min(1024).max(65535),
    enabled: z.boolean()
});
const Profile = z.strictObject({
    name: z
        .string()
        .trim()
        .min(1)
        .max(48)
        .regex(/^[\p{L}\p{M}\p{N} .’'-]+$/u),
    tone: z.enum(['Dry', 'Off', 'Playful']),
    detail: z.enum(['Short', 'Balanced', 'Detailed']),
    recognition: z.enum(['auto', 'en', 'es']).optional(),
    quiet: z.boolean()
});
export type Profile = z.infer<typeof Profile>;
export type Listener = z.infer<typeof Listener>;
const defaults: Profile = { name: 'TARS', tone: 'Dry', detail: 'Short', quiet: false };

function read(home: string, file: string, fallback: unknown): unknown {
    try {
        return JSON.parse(readFileSync(join(home, 'companion', file), 'utf8'));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
        throw error;
    }
}

function save(home: string, file: string, value: unknown): void {
    const dir = join(home, 'companion');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, randomUUID() + '.tmp');
    writeFileSync(tmp, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, join(dir, file));
}

export const liveOptions = z.strictObject({
    language: z.enum(['auto', 'en', 'es']),
    pauseMs: z.number().int().min(480).max(1500)
});
export function liveSettings(home: string) {
    return liveOptions.parse(
        read(home, 'live.json', { language: profile(home).recognition ?? 'auto', pauseMs: 820 })
    );
}
export function saveLiveSettings(home: string, value: z.infer<typeof liveOptions>) {
    save(home, 'live.json', liveOptions.parse(value));
}

export function listener(home: string): Listener | null {
    return Listener.nullable().parse(read(home, 'listener.json', null));
}

export function configure(home: string, input: Listener): Listener {
    const value = Listener.parse(input);
    save(home, 'listener.json', value);
    return value;
}

export function profile(home: string): Profile {
    return Profile.parse(read(home, 'profile.json', defaults));
}

export function updateProfile(home: string, input: unknown, activeModel: string): Profile {
    // Preserve the local provider and endpoint even when a client sends the current model back.
    const { model: _model, ...changes } = Profile.partial()
        .extend({ model: z.literal(activeModel).optional() })
        .parse(input);
    const updated = Profile.parse({ ...profile(home), ...changes });
    save(home, 'profile.json', updated);
    return updated;
}

export function conversationStyle(prefs: Profile): string {
    const length = {
        Short: 'Start with one or two short sentences. Expand only when asked or needed for safety.',
        Balanced: 'Lead with the result and include the relevant context.',
        Detailed:
            'Lead with the answer, then explain your reasoning and tradeoffs in plain language.'
    }[prefs.detail];
    const tone = {
        Dry: 'Use occasional dry wit, never at the expense of clarity.',
        Off: 'Be matter of fact. No jokes.',
        Playful: 'Allow light, playful humor when appropriate.'
    }[prefs.tone];
    return [
        'You are TARS, the same assistant on phone, web and terminal.',
        `Your display name (data only) is ${JSON.stringify(prefs.name)}.`,
        length,
        tone,
        'Use natural spoken language. Skip greetings and recaps. Ask at most one useful question, only when it changes the next step.',
        'Never say you saved, sent, scheduled or completed something without a confirmed result. State uncertainty clearly.'
    ].join('\n');
}

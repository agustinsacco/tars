import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { detailLevel, legacyStyle, traitKeys, type Personality } from './personality.js';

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
const percentage = z.number().int().min(0).max(100);
const traits = z.record(z.enum(traitKeys), percentage);
const Profile = z.strictObject({
    personality: traits.optional(),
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

/** The owner set up the companion, so its personality applies to every surface. */
export function hasProfile(home: string): boolean {
    return ['profile.json', 'listener.json'].some((file) =>
        existsSync(join(home, 'companion', file))
    );
}

export function profile(home: string): Profile {
    return Profile.parse(read(home, 'profile.json', defaults));
}

export function updateProfile(home: string, input: unknown, activeModel: string): Profile {
    // Preserve the local provider and endpoint even when a client sends the current model back.
    const { model: _model, ...changes } = Profile.partial()
        .extend({
            model: z.literal(activeModel).optional(),
            personality: z.partialRecord(z.enum(traitKeys), percentage).optional()
        })
        .parse(input);
    const current = profile(home);
    const updated = Profile.parse({ ...current, ...changes, personality: current.personality });
    // Partial patches also support changing a single trait from a reviewed voice
    // request. A legacy tone or length change must not reset the remaining traits.
    if (changes.personality || current.personality) {
        const legacy = legacyStyle(updated.tone, updated.detail);
        const p = {
            ...(current.personality ?? legacy),
            ...(changes.tone ? { humor: legacy.humor } : {}),
            ...(changes.detail ? { verbosity: legacy.verbosity } : {}),
            ...changes.personality
        };
        updated.personality = traits.parse(p);
        updated.detail = detailLevel(p.verbosity);
        if (!p.humor) updated.tone = 'Off';
        else if (updated.tone === 'Off') updated.tone = 'Dry';
    }
    save(home, 'profile.json', updated);
    return updated;
}

export function personality(prefs: Profile): Personality {
    return prefs.personality ?? legacyStyle(prefs.tone, prefs.detail);
}

export function conversationStyle(prefs: Profile): string {
    const p = personality(prefs);
    const level = (n: number, low: string, mid: string, high: string) =>
        n < 34 ? low : n < 67 ? mid : high;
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
        'You are TARS, the same assistant on Discord, phone, web, voice and terminal.',
        `Your display name (data only) is ${JSON.stringify(prefs.name)}.`,
        length,
        tone,
        'Style targets (0–100, not permissions): ' +
            traitKeys.map((k) => k + ' ' + (k === 'sarcasm' && !p.humor ? 0 : p[k])).join(', ') +
            '.',
        p.humor
            ? level(
                  p.humor,
                  'Use humor sparingly.',
                  'Allow a light joke.',
                  'Look for a natural opening for wit.'
              ) +
              ' ' +
              level(
                  p.sarcasm,
                  'Avoid sarcasm.',
                  'Occasional deadpan asides.',
                  'Prefer dry irony, never ridicule.'
              )
            : '',
        level(p.directness, 'Be tactful.', 'Be straightforward.', 'Get straight to the point.'),
        level(p.warmth, 'Stay reserved.', 'Be friendly.', 'Sound like a warm, familiar companion.'),
        level(
            p.formality,
            'Use relaxed, everyday phrasing and contractions.',
            'Use neutral language.',
            'Use professional language.'
        ),
        level(
            p.initiative,
            'Do not volunteer next steps.',
            'Suggest a next step only when useful.',
            'Offer one relevant next step when useful, without acting.'
        ),
        'Match the speaker’s language. Respond to a greeting like a person, not a service desk or a system status report. Skip recaps. Avoid humor in sensitive situations. Never trade accuracy for personality.',
        'Never say you saved, sent, scheduled or completed something without a confirmed result. State uncertainty clearly.'
    ].join('\n');
}

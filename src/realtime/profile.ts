import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { GatewayError } from '../gateway/gateway-types.js';
import { DLPService } from '../utils/dlp-service.js';

/**
 * Haru voice customization for the opt-in Realtime Lab.
 *
 * Only the owner changes this profile: through authenticated `POST /v2/realtime/profile`
 * requests bound to one device, or through the exact `set your voice style to …` command
 * taken from an owner transcript. Style is a closed set of choices rendered from fixed text,
 * so nothing freeform reaches the Haru card. Reference clips are owner-attested, strictly
 * validated WAV files stored machine-locally under `data/gateway` (excluded from portable
 * exports) and are never deleted by this module; only incomplete uploads, which live in
 * bounded memory, are discarded.
 */

export const REALTIME_TONES = {
    natural: 'Natural',
    calm: 'Calm',
    warm: 'Warm',
    bright: 'Bright',
    energetic: 'Energetic'
} as const;
export const REALTIME_ACCENTS = {
    any: 'No accent preference',
    american: 'American',
    british: 'British',
    australian: 'Australian',
    irish: 'Irish',
    scottish: 'Scottish',
    indian: 'Indian',
    'south african': 'South African'
} as const;
export type RealtimeTone = keyof typeof REALTIME_TONES;
export type RealtimeAccent = keyof typeof REALTIME_ACCENTS;

/** Canonical reference clip: RIFF WAV, PCM16 LE, mono, 24 kHz, 44-byte header. */
export const REFERENCE_RATE = 24000;
export const REFERENCE_MIN_SECONDS = 3;
export const REFERENCE_MAX_SECONDS = 30;
export const REFERENCE_MAX_CLIPS = 8;
/** Raw bytes per chunk; its base64 form plus JSON framing stays well under the 64 KiB body cap. */
export const REFERENCE_CHUNK_BYTES = 32 * 1024;
export const TRANSCRIPT_MAX_CHARS = 500;
const HEADER_BYTES = 44;
const MIN_BYTES = HEADER_BYTES + REFERENCE_MIN_SECONDS * REFERENCE_RATE * 2;
const MAX_BYTES = HEADER_BYTES + REFERENCE_MAX_SECONDS * REFERENCE_RATE * 2;
/** Peak below roughly -34 dBFS is treated as an empty recording. */
const MIN_PEAK = 650;
const UPLOAD_TTL_MS = 10 * 60_000;
const MAX_PENDING_UPLOADS = 2;

const Sha = z.string().regex(/^[0-9a-f]{64}$/);
const Clip = z.strictObject({
    transcript: z.string().min(1).max(TRANSCRIPT_MAX_CHARS),
    seconds: z.number().positive().max(REFERENCE_MAX_SECONDS),
    savedAt: z.iso.datetime()
});
const Stored = z.strictObject({
    tone: z.enum(Object.keys(REALTIME_TONES) as [RealtimeTone, ...RealtimeTone[]]),
    accent: z.enum(Object.keys(REALTIME_ACCENTS) as [RealtimeAccent, ...RealtimeAccent[]]),
    active: Sha.nullable(),
    previous: Sha.nullable(),
    clips: z.record(Sha, Clip)
});
type Stored = z.infer<typeof Stored>;
const defaults: Stored = {
    tone: 'natural',
    accent: 'any',
    active: null,
    previous: null,
    clips: {}
};

const Transcript = z
    .string()
    .trim()
    .min(1, 'Type the words spoken in the clip.')
    .max(TRANSCRIPT_MAX_CHARS)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u, 'Use plain text for the transcript.');
const Upload = z.uuid();
const Base64Chunk = z
    .string()
    .min(4)
    .max(Math.ceil(REFERENCE_CHUNK_BYTES / 3) * 4)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/);
const Command = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('get') }),
    z.strictObject({
        action: z.literal('style'),
        tone: Stored.shape.tone,
        accent: Stored.shape.accent
    }),
    z.strictObject({
        action: z.literal('begin'),
        consent: z.literal(true),
        bytes: z.number().int().min(MIN_BYTES).max(MAX_BYTES),
        sha256: Sha,
        transcript: Transcript
    }),
    z.strictObject({
        action: z.literal('chunk'),
        upload: Upload,
        offset: z.number().int().min(0).max(MAX_BYTES),
        data: Base64Chunk
    }),
    z.strictObject({ action: z.literal('commit'), upload: Upload }),
    z.strictObject({ action: z.literal('cancel') }),
    z.strictObject({ action: z.literal('restore') }),
    z.strictObject({ action: z.literal('off') })
]);

function directory(home: string) {
    return join(home, 'data', 'gateway', 'realtime');
}
function clipPath(home: string, sha: string) {
    return join(directory(home), `ref-${sha}.wav`);
}
function checkDirectory(home: string) {
    for (const path of [join(home, 'data', 'gateway'), directory(home)]) {
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (
            stat &&
            (!stat.isDirectory() ||
                (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)))
        )
            throw Error('Unsafe profile directory');
    }
}
function ensureDirectory(home: string) {
    checkDirectory(home);
    mkdirSync(join(home, 'data', 'gateway'), { recursive: true, mode: 0o700 });
    mkdirSync(directory(home), { recursive: true, mode: 0o700 });
    checkDirectory(home);
}
function read(home: string): Stored {
    checkDirectory(home);
    try {
        const file = lstatSync(join(directory(home), 'profile.json'));
        if (!file.isFile() || file.size > 100000) throw Error('Invalid voice profile');
        return Stored.parse(
            JSON.parse(readFileSync(join(directory(home), 'profile.json'), 'utf8'))
        );
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...defaults, clips: {} };
        throw error;
    }
}
function writeAtomic(home: string, file: string, data: string | Buffer) {
    ensureDirectory(home);
    const temp = join(directory(home), randomUUID() + '.tmp');
    writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true });
    renameSync(temp, join(directory(home), file));
}
function save(home: string, profile: Stored) {
    writeAtomic(home, 'profile.json', JSON.stringify(Stored.parse(profile)) + '\n');
}

/** Fixed, card-safe text built only from the closed choice sets. */
export function renderStyle(tone: RealtimeTone, accent: RealtimeAccent): string {
    const text = `${REALTIME_TONES[tone]} tone`;
    return accent === 'any' ? text : `${text}, ${REALTIME_ACCENTS[accent]} accent`;
}

/** Strict canonical WAV check; returns the duration in seconds or a user-facing reason. */
export function checkReferenceWav(wav: Buffer): { seconds: number } | { problem: string } {
    if (wav.length < MIN_BYTES)
        return { problem: `Use a clip of at least ${REFERENCE_MIN_SECONDS} seconds.` };
    if (wav.length > MAX_BYTES)
        return { problem: `Use a clip of at most ${REFERENCE_MAX_SECONDS} seconds.` };
    const data = wav.length - HEADER_BYTES;
    const canonical =
        wav.toString('latin1', 0, 4) === 'RIFF' &&
        wav.readUInt32LE(4) === wav.length - 8 &&
        wav.toString('latin1', 8, 16) === 'WAVEfmt ' &&
        wav.readUInt32LE(16) === 16 &&
        wav.readUInt16LE(20) === 1 &&
        wav.readUInt16LE(22) === 1 &&
        wav.readUInt32LE(24) === REFERENCE_RATE &&
        wav.readUInt32LE(28) === REFERENCE_RATE * 2 &&
        wav.readUInt16LE(32) === 2 &&
        wav.readUInt16LE(34) === 16 &&
        wav.toString('latin1', 36, 40) === 'data' &&
        wav.readUInt32LE(40) === data &&
        data % 2 === 0;
    if (!canonical) return { problem: 'Use a mono 16-bit 24 kHz WAV clip.' };
    let peak = 0;
    for (let at = HEADER_BYTES; at < wav.length && peak < MIN_PEAK; at += 2)
        peak = Math.max(peak, Math.abs(wav.readInt16LE(at)));
    if (peak < MIN_PEAK) return { problem: 'That clip is nearly silent. Choose a clearer one.' };
    return { seconds: Math.round((data / (REFERENCE_RATE * 2)) * 10) / 10 };
}

function readClip(home: string, sha: string): Buffer | undefined {
    let wav: Buffer;
    try {
        const file = lstatSync(clipPath(home, sha));
        if (!file.isFile() || file.size > MAX_BYTES) return undefined;
        wav = readFileSync(clipPath(home, sha));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
    // A clip that changed on disk is not the one the owner approved.
    if (createHash('sha256').update(wav).digest('hex') !== sha) return undefined;
    return 'seconds' in checkReferenceWav(wav) ? wav : undefined;
}

/**
 * The profile for the next Haru session. `reference` is present only when the approved clip is
 * intact on disk, and then always with its transcript.
 */
export async function realtimeProfile(
    home: string
): Promise<{ style: string; reference?: Buffer; transcript?: string }> {
    const profile = read(home);
    const style = renderStyle(profile.tone, profile.accent);
    const reference = profile.active ? readClip(home, profile.active) : undefined;
    if (!reference || !profile.active) return { style };
    return { style, reference, transcript: profile.clips[profile.active].transcript };
}

interface PendingUpload {
    id: string;
    home: string;
    deviceId: string;
    bytes: number;
    sha256: string;
    transcript: string;
    chunks: Buffer[];
    received: number;
    timer: NodeJS.Timeout;
}
/** Incomplete uploads only live here: bounded, per device, expiring. Never written to disk. */
const pending = new Map<string, PendingUpload>();

/** Discard incomplete uploads for one device (revocation) or all devices (shutdown). */
export function cancelProfileUploads(deviceId?: string): void {
    for (const upload of [...pending.values()]) {
        if (deviceId !== undefined && upload.deviceId !== deviceId) continue;
        clearTimeout(upload.timer);
        pending.delete(upload.deviceId);
    }
}

function clipView(profile: Stored, sha: string | null) {
    if (!sha) return null;
    const { seconds, savedAt } = profile.clips[sha];
    return { seconds, savedAt };
}
function view(home: string, profile: Stored, deviceId: string) {
    const upload = pending.get(deviceId);
    return {
        tone: profile.tone,
        accent: profile.accent,
        style: renderStyle(profile.tone, profile.accent),
        reference:
            profile.active && readClip(home, profile.active)
                ? clipView(profile, profile.active)
                : null,
        previous: clipView(profile, profile.previous),
        clips: Object.keys(profile.clips).length,
        maxClips: REFERENCE_MAX_CLIPS,
        upload:
            upload && upload.home === home
                ? { id: upload.id, received: upload.received, bytes: upload.bytes }
                : null
    };
}
export type RealtimeProfileView = ReturnType<typeof view>;

function full(profile: Stored, sha: string) {
    return !(sha in profile.clips) && Object.keys(profile.clips).length >= REFERENCE_MAX_CLIPS;
}
function owned(home: string, deviceId: string, id: string): PendingUpload {
    const upload = pending.get(deviceId);
    if (!upload || upload.id !== id || upload.home !== home)
        throw new GatewayError(409, 'That upload expired. Start again.');
    return upload;
}

/** `POST /v2/realtime/profile`. The caller authenticates the device and enforces the 64 KiB body. */
export async function profileCommand(
    home: string,
    body: unknown,
    signal: AbortSignal,
    deviceId: string
): Promise<RealtimeProfileView> {
    signal.throwIfAborted();
    if (!deviceId) throw new GatewayError(400, 'Unknown device.');
    const command = Command.parse(body);
    const profile = read(home);
    switch (command.action) {
        case 'get':
            break;
        case 'style':
            profile.tone = command.tone;
            profile.accent = command.accent;
            save(home, profile);
            break;
        case 'begin': {
            if (DLPService.scrub(command.transcript) !== command.transcript)
                throw new GatewayError(400, 'Remove sensitive data from the transcript.');
            if (full(profile, command.sha256))
                throw new GatewayError(
                    409,
                    `You already have ${REFERENCE_MAX_CLIPS} saved clips on this host. TARS doesn’t delete them automatically.`
                );
            cancelProfileUploads(deviceId);
            if (pending.size >= MAX_PENDING_UPLOADS)
                throw new GatewayError(409, 'Another upload is in progress. Try again shortly.');
            const id = randomUUID();
            const timer = setTimeout(() => {
                if (pending.get(deviceId)?.id === id) pending.delete(deviceId);
            }, UPLOAD_TTL_MS);
            timer.unref();
            pending.set(deviceId, {
                id,
                home,
                deviceId,
                bytes: command.bytes,
                sha256: command.sha256,
                transcript: command.transcript,
                chunks: [],
                received: 0,
                timer
            });
            break;
        }
        case 'chunk': {
            const upload = owned(home, deviceId, command.upload);
            const data = Buffer.from(command.data, 'base64');
            if (data.toString('base64') !== command.data || data.length > REFERENCE_CHUNK_BYTES)
                throw new GatewayError(400, 'Invalid clip data.');
            if (command.offset !== upload.received)
                throw new GatewayError(409, 'Clip data arrived out of order. Start again.');
            if (upload.received + data.length > upload.bytes) {
                cancelProfileUploads(deviceId);
                throw new GatewayError(400, 'The clip is larger than announced.');
            }
            upload.chunks.push(data);
            upload.received += data.length;
            break;
        }
        case 'commit': {
            const upload = owned(home, deviceId, command.upload);
            cancelProfileUploads(deviceId);
            if (upload.received !== upload.bytes)
                throw new GatewayError(400, 'The clip is incomplete. Start again.');
            const wav = Buffer.concat(upload.chunks, upload.received);
            if (createHash('sha256').update(wav).digest('hex') !== upload.sha256)
                throw new GatewayError(400, 'The clip changed during upload. Start again.');
            const checked = checkReferenceWav(wav);
            if ('problem' in checked) throw new GatewayError(400, checked.problem);
            // Re-read: another device may have saved a clip while this one uploaded.
            const latest = read(home);
            if (full(latest, upload.sha256))
                throw new GatewayError(
                    409,
                    `You already have ${REFERENCE_MAX_CLIPS} saved clips on this host. TARS doesn’t delete them automatically.`
                );
            signal.throwIfAborted();
            if (!readClip(home, upload.sha256)) writeAtomic(home, `ref-${upload.sha256}.wav`, wav);
            latest.clips[upload.sha256] = {
                transcript: upload.transcript,
                seconds: checked.seconds,
                savedAt: new Date().toISOString()
            };
            if (latest.active !== upload.sha256) {
                if (latest.active) latest.previous = latest.active;
                latest.active = upload.sha256;
            }
            save(home, latest);
            return view(home, latest, deviceId);
        }
        case 'cancel':
            cancelProfileUploads(deviceId);
            break;
        case 'restore': {
            if (!profile.previous || !readClip(home, profile.previous))
                throw new GatewayError(409, 'There is no earlier clip to restore.');
            [profile.active, profile.previous] = [profile.previous, profile.active];
            save(home, profile);
            break;
        }
        case 'off':
            if (profile.active) {
                profile.previous = profile.active;
                profile.active = null;
                save(home, profile);
            }
            break;
    }
    return view(home, profile, deviceId);
}

const fillers = new Set(['a', 'an', 'and', 'with', 'tone', 'accent', 'voice', 'style', 'english']);

function parseStyle(
    phrase: string
): { tone?: RealtimeTone; accent?: RealtimeAccent; reset?: true } | undefined {
    const words = phrase
        .toLowerCase()
        .replace(/[,;]/g, ' ')
        .split(/\s+/)
        .filter((w) => w && !fillers.has(w));
    if (words.length === 1 && (words[0] === 'default' || words[0] === 'normal'))
        return { reset: true };
    const result: { tone?: RealtimeTone; accent?: RealtimeAccent } = {};
    for (let i = 0; i < words.length; i++) {
        const pair = `${words[i]} ${words[i + 1] ?? ''}`;
        if (Object.hasOwn(REALTIME_ACCENTS, pair)) {
            if (result.accent) return undefined;
            result.accent = pair as RealtimeAccent;
            i++;
        } else if (Object.hasOwn(REALTIME_TONES, words[i])) {
            if (result.tone) return undefined;
            result.tone = words[i] as RealtimeTone;
        } else if (Object.hasOwn(REALTIME_ACCENTS, words[i]) && words[i] !== 'any') {
            if (result.accent) return undefined;
            result.accent = words[i] as RealtimeAccent;
        } else return undefined;
    }
    return result.tone || result.accent ? result : undefined;
}

/**
 * Deterministic owner command: `set your voice style to <tone and/or accent>` or `… to default`.
 * Call only with a complete, non-private owner transcript — never with model output, Haru
 * captions, retrieved context or attachments. Unknown words change nothing.
 */
export async function voiceStyleAction(
    home: string,
    text: string,
    signal: AbortSignal,
    effect?: { turnId: string; committed: () => void }
): Promise<string | undefined> {
    signal.throwIfAborted();
    if (text.length > 200) return undefined;
    const command = text
        .trim()
        .replace(/^(?:tars[, ]+)?(?:please )?/i, '')
        .replace(/[.!]$/, '')
        .trim();
    const match =
        /^set (?:your |the )?(?:realtime |haru(?:'s|’s)? )?voice style to ([\p{L} ,;-]{1,80})$/iu.exec(
            command
        );
    if (!match) return undefined;
    if (DLPService.scrub(match[1]) !== match[1]) return undefined;
    const choice = parseStyle(match[1]);
    if (!choice)
        return `I can set the Haru voice tone to ${Object.keys(REALTIME_TONES).join(', ')}, and the accent to ${Object.keys(
            REALTIME_ACCENTS
        )
            .filter((a) => a !== 'any')
            .join(', ')}, or default. Nothing changed.`;
    const profile = read(home);
    const tone = choice.reset ? defaults.tone : (choice.tone ?? profile.tone);
    const accent = choice.reset ? defaults.accent : (choice.accent ?? profile.accent);
    const spoken =
        `${REALTIME_TONES[tone].toLowerCase()} tone` +
        (accent === 'any'
            ? ' with no accent preference'
            : ` with ${/^[AEIOU]/.test(REALTIME_ACCENTS[accent]) ? 'an' : 'a'} ${REALTIME_ACCENTS[accent]} accent`);
    if (tone === profile.tone && accent === profile.accent)
        return `Haru voice style is already ${spoken}.`;
    signal.throwIfAborted();
    save(home, { ...profile, tone, accent });
    effect?.committed();
    const caveat =
        accent === 'any'
            ? ''
            : ' Haru treats the accent as a hint and may not keep it; a reference clip has more effect.';
    return `Haru voice style set to ${spoken}. It applies the next time you open Realtime.${caveat}`;
}

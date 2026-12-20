import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Client } from './api';
import { Problem, Row, Tile } from './ui';
import './RealtimeProfile.css';

/** Mirrors `RealtimeProfileView` from the host's `src/realtime/profile.ts`. */
export interface RealtimeProfileView {
    tone: string;
    accent: string;
    style: string;
    reference: { seconds: number; savedAt: string } | null;
    previous: { seconds: number; savedAt: string } | null;
    clips: number;
    maxClips: number;
    upload: { id: string; received: number; bytes: number } | null;
}

const tones = {
    natural: 'Natural',
    calm: 'Calm',
    warm: 'Warm',
    bright: 'Bright',
    energetic: 'Energetic'
};
const accents = {
    any: 'No accent preference',
    american: 'American',
    british: 'British',
    australian: 'Australian',
    irish: 'Irish',
    scottish: 'Scottish',
    indian: 'Indian',
    'south african': 'South African'
};
const RATE = 24000;
const MIN_SECONDS = 3;
const MAX_SECONDS = 30;
const CHUNK_BYTES = 32 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** Decode any browser-supported clip, resample to 24 kHz mono and encode canonical PCM16 WAV. */
async function referenceWav(file: File): Promise<Uint8Array<ArrayBuffer>> {
    if (file.size > MAX_FILE_BYTES) throw Error('Choose an audio file under 25 MB.');
    // decodeAudioData resamples to the context's rate.
    const context = new OfflineAudioContext(1, 1, RATE);
    let audio: AudioBuffer;
    try {
        audio = await context.decodeAudioData(await file.arrayBuffer());
    } catch {
        throw Error('This file couldn’t be read as audio.');
    }
    if (audio.duration < MIN_SECONDS || audio.duration > MAX_SECONDS)
        throw Error(`Choose a clip between ${MIN_SECONDS} and ${MAX_SECONDS} seconds long.`);
    const length = audio.length;
    const out = new Uint8Array(44 + length * 2);
    const view = new DataView(out.buffer);
    const ascii = (offset: number, s: string) => {
        for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
    };
    ascii(0, 'RIFF');
    view.setUint32(4, out.length - 8, true);
    ascii(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, RATE, true);
    view.setUint32(28, RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    ascii(36, 'data');
    view.setUint32(40, length * 2, true);
    const channels = Array.from({ length: audio.numberOfChannels }, (_, c) =>
        audio.getChannelData(c)
    );
    for (let i = 0; i < length; i++) {
        let v = 0;
        for (const channel of channels) v += channel[i];
        v /= channels.length;
        view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(v * 32768))), true);
    }
    return out;
}

function base64(bytes: Uint8Array) {
    let text = '';
    for (let i = 0; i < bytes.length; i += 4096)
        text += String.fromCharCode(...bytes.subarray(i, i + 4096));
    return btoa(text);
}
async function sha256(bytes: Uint8Array<ArrayBuffer>) {
    if (!crypto.subtle) throw Error('Uploading a clip requires a secure connection.');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}
const savedOn = (iso: string) =>
    new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export function RealtimeProfile({
    api,
    online
}: {
    api: Pick<Client, 'request'>;
    online: boolean;
}) {
    const cache = useQueryClient();
    const [profile, setProfile] = useState<RealtimeProfileView>();
    const [error, setError] = useState<Error | null>(null);
    const [pending, setPending] = useState<string>();
    const [tone, setTone] = useState('natural');
    const [accent, setAccent] = useState('any');
    const [file, setFile] = useState<File>();
    const [transcript, setTranscript] = useState('');
    const [consent, setConsent] = useState(false);
    const [progress, setProgress] = useState<number>();
    const upload = useRef<AbortController>(null);
    const picker = useRef<HTMLInputElement>(null);

    async function send(body: object, signal?: AbortSignal) {
        const view = await api.request<RealtimeProfileView>(
            'realtime/profile',
            'POST',
            body,
            signal
        );
        setProfile(view);
        if (!view.upload) void cache.invalidateQueries({ queryKey: ['realtime/status'] });
        return view;
    }
    async function run(label: string, body: object) {
        setPending(label);
        setError(null);
        try {
            const view = await send(body);
            setTone(view.tone);
            setAccent(view.accent);
        } catch (e) {
            setError(e as Error);
        } finally {
            setPending(undefined);
        }
    }
    useEffect(() => {
        if (!online) return;
        const controller = new AbortController();
        api.request<RealtimeProfileView>(
            'realtime/profile',
            'POST',
            { action: 'get' },
            controller.signal
        )
            .then((view) => {
                setProfile(view);
                setTone(view.tone);
                setAccent(view.accent);
            })
            .catch((e: Error) => {
                if (!controller.signal.aborted) setError(e);
            });
        return () => controller.abort();
    }, [api, online]);
    useEffect(
        () => () => {
            // Leaving the screen discards an unfinished upload on the host.
            if (upload.current) {
                upload.current.abort();
                void api.request('realtime/profile', 'POST', { action: 'cancel' }).catch(() => {});
            }
        },
        [api]
    );

    async function save() {
        if (!file) return;
        const controller = new AbortController();
        upload.current = controller;
        setPending('upload');
        setError(null);
        setProgress(0);
        try {
            const wav = await referenceWav(file);
            const begun = await send(
                {
                    action: 'begin',
                    consent: true,
                    bytes: wav.length,
                    sha256: await sha256(wav),
                    transcript: transcript.trim()
                },
                controller.signal
            );
            const id = begun.upload!.id;
            for (let offset = 0; offset < wav.length; offset += CHUNK_BYTES) {
                controller.signal.throwIfAborted();
                await api.request(
                    'realtime/profile',
                    'POST',
                    {
                        action: 'chunk',
                        upload: id,
                        offset,
                        data: base64(wav.subarray(offset, offset + CHUNK_BYTES))
                    },
                    controller.signal
                );
                setProgress(Math.min(1, (offset + CHUNK_BYTES) / wav.length));
            }
            await send({ action: 'commit', upload: id }, controller.signal);
            setFile(undefined);
            setTranscript('');
            setConsent(false);
            if (picker.current) picker.current.value = '';
        } catch (e) {
            if (!controller.signal.aborted) setError(e as Error);
            void api.request('realtime/profile', 'POST', { action: 'cancel' }).catch(() => {});
        } finally {
            if (upload.current === controller) upload.current = null;
            setPending(undefined);
            setProgress(undefined);
        }
    }

    const busy = !online || !profile || !!pending;
    const styleDirty = !!profile && (tone !== profile.tone || accent !== profile.accent);
    const full = !!profile && profile.clips >= profile.maxClips;
    return (
        <section className="realtime-profile stack card" aria-label="Haru voice">
            <div className="flex">
                <Tile name="wave" signal={!!profile?.reference} />
                <div className="grow" role="status">
                    <h3>Haru · Realtime</h3>
                    <p className="sub">
                        {!profile
                            ? !online
                                ? 'Reconnect to manage Haru.'
                                : error
                                  ? 'Profile unavailable'
                                  : 'Loading…'
                            : profile.reference
                              ? `${profile.style} · ${profile.reference.seconds} s reference clip saved ${savedOn(profile.reference.savedAt)}`
                              : `${profile.style} · No reference clip`}
                    </p>
                </div>
            </div>
            <p className="sub">
                Changes apply the next time you start Realtime, not to Core replies. Style is only a
                hint: Haru may not follow it, especially the accent. A reference clip has more
                effect.
            </p>
            <div className="realtime-style">
                <label className="field">
                    Tone
                    <select value={tone} disabled={busy} onChange={(e) => setTone(e.target.value)}>
                        {Object.entries(tones).map(([id, label]) => (
                            <option key={id} value={id}>
                                {label}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="field">
                    Accent
                    <select
                        value={accent}
                        disabled={busy}
                        onChange={(e) => setAccent(e.target.value)}
                    >
                        {Object.entries(accents).map(([id, label]) => (
                            <option key={id} value={id}>
                                {label}
                            </option>
                        ))}
                    </select>
                </label>
            </div>
            <button
                type="button"
                className="soft"
                disabled={busy || !styleDirty}
                onClick={() => void run('style', { action: 'style', tone, accent })}
            >
                {pending === 'style' ? 'Saving…' : styleDirty ? 'Save style' : 'Style saved'}
            </button>

            <h3>Reference clip</h3>
            {profile && !profile.reference && (
                <p className="sub">
                    Without a clip, Haru’s voice may sound different from one session to the next.
                </p>
            )}
            {(profile?.reference || profile?.previous) && (
                <div className="realtime-actions">
                    {profile.previous && (
                        <button
                            type="button"
                            className="soft"
                            disabled={busy}
                            onClick={() => void run('restore', { action: 'restore' })}
                        >
                            {profile.reference ? 'Switch to previous clip' : 'Use previous clip'}
                        </button>
                    )}
                    {profile.reference && (
                        <button
                            type="button"
                            className="soft"
                            disabled={busy}
                            onClick={() => void run('off', { action: 'off' })}
                        >
                            Stop using clip
                        </button>
                    )}
                </div>
            )}
            <p className="sub">
                Use a 3–30 second recording of one person speaking clearly, with the exact words
                they say. The clip and its words are stored only on your host, outside exports, and
                used only to shape Haru’s voice.{' '}
                {profile &&
                    `${profile.clips} of ${profile.maxClips} clips saved. TARS never deletes saved clips automatically, so new uploads stop at the limit.`}
            </p>
            {full ? (
                <p className="notice">
                    The clip limit is reached. You can still switch between your current and
                    previous clip.
                </p>
            ) : (
                <>
                    <input
                        ref={picker}
                        type="file"
                        accept="audio/*"
                        aria-label="Reference clip file"
                        disabled={busy}
                        onChange={(e) => setFile(e.target.files?.[0])}
                    />
                    <label className="field">
                        Exact words spoken in the clip
                        <textarea
                            rows={2}
                            maxLength={500}
                            autoComplete="off"
                            disabled={busy}
                            value={transcript}
                            onChange={(e) => setTranscript(e.target.value)}
                        />
                    </label>
                    <Row
                        icon="shield"
                        title="I have the right to use this voice"
                        detail="It’s my own voice, or the speaker gave permission for this use."
                        checked={consent}
                        disabled={busy}
                        onClick={() => setConsent(!consent)}
                    />
                    <div className="realtime-actions">
                        <button
                            type="button"
                            className="solid"
                            disabled={busy || !file || !consent || !transcript.trim()}
                            onClick={() => void save()}
                        >
                            {pending === 'upload'
                                ? `Saving clip… ${Math.round((progress ?? 0) * 100)}%`
                                : 'Save reference clip'}
                        </button>
                        {pending === 'upload' && (
                            <button
                                type="button"
                                className="soft"
                                onClick={() => upload.current?.abort()}
                            >
                                Cancel
                            </button>
                        )}
                    </div>
                </>
            )}
            <Problem error={error} />
        </section>
    );
}

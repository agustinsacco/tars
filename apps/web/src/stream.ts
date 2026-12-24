import type { Client } from './api';
import type { StudioProfile } from './VoiceStudio';
import { Stretch } from './stretch.ts';

interface Packet {
    id: string;
    pcm: string;
    done: boolean;
}
interface Playback {
    preview?: StudioProfile;
    /** Faster or slower, at the same pitch. */
    speed?: number;
    meter?: AnalyserNode;
    /** Where web audio goes. The default is the speaker. */
    output?: AudioNode;
    speaker?: { push(buffer: AudioBuffer): Promise<void> };
    ready?: () => void | Promise<void>;
}

const rate = 24_000;

function decode(pcm: string, remainingFrames: number) {
    const bytes = atob(pcm);
    if (!bytes.length || bytes.length % 2 || bytes.length > remainingFrames * 2)
        throw Error('Invalid speech audio.');
    const samples = new Float32Array(bytes.length / 2);
    for (let i = 0; i < samples.length; i++) {
        const sample = bytes.charCodeAt(2 * i) | (bytes.charCodeAt(2 * i + 1) << 8);
        samples[i] = (sample >= 32768 ? sample - 65536 : sample) / 32768;
    }
    return samples;
}

/** Pull through Client so web sessions and Android's authenticated JSON broker use the same path. */
export async function playSpeechStream(
    api: Client,
    text: string,
    signal: AbortSignal,
    audio: AudioContext,
    { preview, speed = 1, meter, ready, speaker, output = audio.destination }: Playback
): Promise<void> {
    signal.throwIfAborted();
    const queued = new Set<AudioBufferSourceNode>();
    let drained: (() => void) | undefined;
    let id: string | undefined;
    let done = false;
    let frames = 0;
    let started = false;
    let cursor = 0;
    const pace = new Stretch(speed, rate);
    function stop() {
        for (const clip of queued) {
            clip.onended = null;
            clip.stop();
            clip.disconnect();
        }
        queued.clear();
        meter?.disconnect();
        meter = undefined;
        drained?.();
        if (id && !done) {
            // The playback signal may already be aborted. Do not wait on cleanup to stop audio.
            void api.request('studio/cancel', 'POST', { id }).catch(() => {});
            done = true;
        }
    }
    signal.addEventListener('abort', stop, { once: true });
    try {
        while (!done) {
            const packet: Packet = id
                ? await api.request('studio/next', 'POST', { id }, signal)
                : await api.request('studio/stream', 'POST', { text, preview }, signal);
            if (!packet || typeof packet.id !== 'string' || !packet.id || (id && packet.id !== id))
                throw Error('Invalid speech stream.');
            id = packet.id;
            signal.throwIfAborted();
            if (typeof packet.done !== 'boolean' || typeof packet.pcm !== 'string')
                throw Error('Invalid speech stream.');
            done = packet.done;
            const ended = done && !packet.pcm && frames;
            const input = ended ? new Float32Array(0) : decode(packet.pcm, 30 * rate - frames);
            frames += input.length;
            const samples = pace.push(input, done);
            if (!samples.length) continue;
            const buffer = audio.createBuffer(1, samples.length, rate);
            buffer.getChannelData(0).set(samples);
            if (!started) {
                started = true;
                await ready?.();
                signal.throwIfAborted();
                if (!speaker) meter?.connect(output);
                // A short lead absorbs request jitter without waiting for the rest of the utterance.
                cursor = audio.currentTime + 0.04;
            }
            if (speaker) {
                await speaker.push(buffer);
                continue;
            }
            const clip = audio.createBufferSource();
            clip.buffer = buffer;
            clip.connect(meter ?? output);
            clip.onended = () => {
                clip.disconnect();
                queued.delete(clip);
                if (!queued.size) drained?.();
            };
            cursor = Math.max(cursor, audio.currentTime);
            clip.start(cursor);
            queued.add(clip);
            cursor += buffer.duration;
        }
        if (queued.size) await new Promise<void>((resolve) => (drained = resolve));
        signal.throwIfAborted();
    } finally {
        signal.removeEventListener('abort', stop);
        stop();
    }
}

export async function playStudioPreview(
    api: Client,
    profile: StudioProfile,
    text: string,
    signal: AbortSignal
): Promise<void> {
    signal.throwIfAborted();
    const audio = new AudioContext();
    const close = () => void audio.close().catch(() => {});
    signal.addEventListener('abort', close, { once: true });
    try {
        await audio.resume();
        await playSpeechStream(api, text, signal, audio, { preview: profile });
    } finally {
        signal.removeEventListener('abort', close);
        if (!signal.aborted) close();
    }
}

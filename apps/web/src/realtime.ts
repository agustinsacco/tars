import { native, type Client, ApiError } from './api';
import { playSpeechStream } from './stream';
import { speechChunks } from './wav';
import { decodeRealtimePcm, frameMs, RealtimePcm, realtimeRate } from './realtimePcm';
import { maxSeconds, SpeechDetector, wav } from './wav';

export interface LiveAudio {
    phase: 'opening' | 'live' | 'stopped';
    mic: boolean;
    reading?: boolean;
    readError?: boolean;
    muted: boolean;
    caption: string;
    transcript?: string;
    note?: string;
    error?: string;
    frames: number;
    late: number;
    engineMs?: number;
    roundTripMs?: number;
}

export const idleAudio: LiveAudio = {
    phase: 'stopped',
    mic: false,
    muted: false,
    caption: '',
    frames: 0,
    late: 0
};

type Diagnostic =
    | { event: 'capture' | 'playback' | 'transcription' | 'speech'; ms: number }
    | { event: 'interruption' | 'overrun'; count: number }
    | { event: 'delegate'; turnId: string }
    | { event: 'quality'; rating: 1 | 2 | 3 | 4 | 5 };

interface Frame {
    seq: number;
    pcm: string;
    caption?: string;
    ms: number;
}

const interrupted = 'Audio interrupted. Start a new session to reconnect.';

/** One user-authorized session. No session state or audio is written to storage. */
export class RealtimeAudio {
    private state: LiveAudio = { ...idleAudio, phase: 'opening' };
    private readonly abort = new AbortController();
    private readonly pcm = new RealtimePcm();
    private readonly clips = new Set<AudioBufferSourceNode>();
    private audio?: AudioContext;
    private input?: MediaStream;
    private node?: AudioWorkletNode;
    private id?: string;
    private watchdog?: number;
    private sending = false;
    private waiting?: string;
    private cursor = 0;
    private echoUntil = 0;
    private played = false;
    private vad = new SpeechDetector();
    private speech: Float32Array[] = [];
    private overlap = false;
    private tooLong = false;
    private transcribing = false;
    private skipped = false;
    private reading?: AbortController;

    // A final Core answer is never passed to Haru. Keep the model clock running on
    // silence and exclude the playback and its echo tail from both mic consumers.
    stopReading() {
        this.reading?.abort();
    }
    async readAnswer(answer: string) {
        if (this.reading || !this.active() || !this.audio || this.state.phase !== 'live') return;
        const control = (this.reading = new AbortController());
        const signal = AbortSignal.any([control.signal, this.abort.signal]);
        const audio = this.audio;
        this.silence();
        this.speech = [];
        this.vad = new SpeechDetector();
        this.overlap = this.tooLong = this.skipped = false;
        this.update({ reading: true, readError: false, caption: '' });
        const start = performance.now();
        let played = false,
            stream = true;
        const ready = () => {
            if (!played)
                this.report({ event: 'speech', ms: Math.round(performance.now() - start) });
            played = true;
        };
        try {
            for (const text of speechChunks(answer)) {
                signal.throwIfAborted();
                if (stream) {
                    try {
                        await playSpeechStream(this.api, text, signal, audio, { ready });
                        continue;
                    } catch (error) {
                        if (
                            played ||
                            signal.aborted ||
                            (error instanceof ApiError && error.status === 401)
                        )
                            throw error;
                        stream = false;
                    }
                }
                const bytes = await this.api.request<ArrayBuffer>(
                    'voice/speak',
                    'POST',
                    { text },
                    signal
                );
                const buffer = await audio.decodeAudioData(bytes);
                signal.throwIfAborted();
                const source = audio.createBufferSource();
                source.buffer = buffer;
                source.connect(audio.destination);
                const cancel = () => source.stop();
                signal.addEventListener('abort', cancel, { once: true });
                try {
                    await new Promise<void>((resolve) => {
                        source.onended = () => resolve();
                        source.start();
                        ready();
                    });
                } finally {
                    signal.removeEventListener('abort', cancel);
                    source.disconnect();
                }
            }
        } catch {
            if (!signal.aborted) this.update({ readError: true });
        } finally {
            this.reading = undefined;
            this.echoUntil = audio.currentTime + 0.35 + (audio.outputLatency || 0);
            if (this.active()) this.update({ reading: false });
        }
    }

    constructor(
        private api: Client,
        private render: (state: LiveAudio) => void
    ) {}

    private update(patch: Partial<LiveAudio>) {
        this.state = { ...this.state, ...patch };
        this.render(this.state);
    }

    private active() {
        if (document.hidden || !navigator.onLine) this.stop(interrupted);
        return !this.abort.signal.aborted;
    }

    report(event: Diagnostic) {
        if (this.id && !this.abort.signal.aborted)
            void this.api.request('diagnostics', 'POST', { id: this.id, ...event }).catch(() => {});
    }

    private silence() {
        for (const clip of this.clips) {
            clip.onended = null;
            clip.stop();
            clip.disconnect();
        }
        this.clips.clear();
        this.cursor = 0;
    }

    toggleMute() {
        if (!this.active()) return;
        if (!this.state.muted) {
            this.silence();
            this.report({ event: 'interruption', count: 1 });
        }
        this.update({ muted: !this.state.muted });
    }

    private release(id: string) {
        void this.api.request('realtime/stop', 'POST', { id }).catch(() => {});
    }

    stop(error?: string) {
        if (this.abort.signal.aborted) return;
        this.abort.abort();
        clearTimeout(this.watchdog);
        if (this.node) {
            this.node.port.onmessage = this.node.onprocessorerror = null;
            this.node.disconnect();
        }
        this.input?.getTracks().forEach((track) => {
            track.onended = track.onmute = null;
            track.stop();
        });
        this.silence();
        if (this.audio) {
            this.audio.onstatechange = null;
            void this.audio.close().catch(() => {});
        }
        if (this.input) native({ type: 'audio', active: false });
        this.speech = [];
        this.waiting = undefined;
        if (this.id) this.release(this.id);
        this.state = { ...idleAudio, error };
        this.render(this.state);
    }

    async start() {
        if (!this.active()) return;
        this.render(this.state);
        const started = performance.now();
        try {
            const audio = (this.audio = new AudioContext());
            await audio.resume();
            if (!this.active()) return;
            audio.onstatechange = () => {
                if (audio.state !== 'running') this.stop(interrupted);
            };
            await audio.audioWorklet.addModule('/capture.js');
            if (!this.active()) return;
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
                video: false
            });
            if (!this.active()) {
                stream.getTracks().forEach((track) => track.stop());
                return;
            }
            this.input = stream;
            native({ type: 'audio', active: true });
            const track = stream.getAudioTracks()[0];
            if (
                !track ||
                track.readyState === 'ended' ||
                track.muted ||
                track.getSettings().echoCancellation === false
            )
                return this.stop('A working microphone with echo cancellation is required.');
            track.onended = track.onmute = () => this.stop(interrupted);
            this.update({ mic: true });
            // Even after disposal, collect a late admission so its host lane can be released.
            const { id } = await this.api.request<{ id: string }>('realtime/start', 'POST', {
                consent: true
            });
            if (typeof id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id))
                throw Error('Invalid session');
            if (!this.active()) return this.release(id);
            this.id = id;
            const node = (this.node = new AudioWorkletNode(audio, 'capture', {
                channelCount: 1,
                channelCountMode: 'explicit'
            }));
            node.onprocessorerror = () => this.stop(interrupted);
            let first = true;
            const stalled = () => this.stop('Microphone stalled. Try Talk instead.');
            this.watchdog = window.setTimeout(stalled, 1500);
            node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
                if (!this.active()) return;
                clearTimeout(this.watchdog);
                this.watchdog = window.setTimeout(stalled, 1000);
                try {
                    if (first) {
                        this.report({
                            event: 'capture',
                            ms: Math.round(performance.now() - started)
                        });
                        first = false;
                    }
                    if (this.reading) data.fill(0);
                    this.pcm.push(data, audio.sampleRate, (pcm) => this.enqueue(pcm));
                    if (this.active()) this.detect(data, audio);
                } catch {
                    this.stop(interrupted);
                }
            };
            audio.createMediaStreamSource(stream).connect(node);
            node.connect(audio.destination);
            this.update({ phase: 'live' });
        } catch {
            this.stop('Could not start audio. Check microphone access and host availability.');
        }
    }

    private overrun() {
        this.report({ event: 'overrun', count: 1 });
        this.stop('Audio fell behind. Check the connection or use Talk.');
    }

    // The microphone clocks frames. Keep one in flight and at most one waiting; never replay a backlog.
    private enqueue(pcm: string) {
        if (this.waiting) return this.overrun();
        if (this.sending) this.waiting = pcm;
        else void this.send(pcm);
    }

    private async send(pcm: string) {
        this.sending = true;
        const seq = this.state.frames;
        const start = performance.now();
        const deadline = window.setTimeout(() => this.overrun(), 3 * frameMs);
        try {
            const frame = await this.api.request<Frame>(
                'realtime/frame',
                'POST',
                { id: this.id, seq, pcm },
                this.abort.signal
            );
            if (!this.active()) return;
            const elapsed = performance.now() - start;
            if (elapsed >= 3 * frameMs) return this.overrun();
            if (
                frame.seq !== seq ||
                !Number.isFinite(frame.ms) ||
                frame.ms < 0 ||
                (frame.caption !== undefined && typeof frame.caption !== 'string')
            )
                throw Error('Invalid frame');
            const output = decodeRealtimePcm(frame.pcm);
            if (!this.reading && !this.state.muted && output?.some(Boolean))
                this.play(output, elapsed);
            if (!this.active()) return;
            this.update({
                frames: seq + 1,
                late: this.state.late + Number(elapsed > frameMs),
                engineMs: Math.round(frame.ms),
                roundTripMs: Math.round(elapsed),
                caption: this.reading
                    ? ''
                    : (this.state.caption + (frame.caption ?? '')).slice(-350)
            });
            this.sending = false;
            if (this.waiting) {
                const next = this.waiting;
                this.waiting = undefined;
                void this.send(next);
            }
        } catch {
            this.stop('Live stream ended unexpectedly. You can still use Talk.');
        } finally {
            clearTimeout(deadline);
        }
    }

    private play(output: Float32Array, elapsed: number) {
        const audio = this.audio!;
        const now = audio.currentTime;
        if (this.cursor - now > (2 * frameMs) / 1000) return this.overrun();
        const clip = audio.createBufferSource();
        clip.buffer = audio.createBuffer(1, output.length, realtimeRate);
        clip.buffer.getChannelData(0).set(output);
        clip.connect(audio.destination);
        clip.onended = () => {
            this.clips.delete(clip);
            clip.disconnect();
        };
        const at = Math.max(this.cursor, now + 0.025);
        clip.start(at);
        this.clips.add(clip);
        this.cursor = at + clip.buffer.duration;
        this.echoUntil = this.cursor + 0.25 + (audio.outputLatency || 0);
        if (!this.played) {
            this.played = true;
            this.report({ event: 'playback', ms: Math.round(elapsed + (at - now) * 1000) });
        }
    }

    private detect(data: Float32Array, audio: AudioContext) {
        const rate = audio.sampleRate;
        const endpoint = this.vad.push(data, rate);
        // Keep detecting pauses while a request is pinned. Clearing it mid-sentence must
        // never make a truncated tail eligible for the next confirmation.
        if (this.transcribing || this.state.transcript || this.skipped) {
            this.skipped = this.vad.speaking && !endpoint;
            if (endpoint) this.vad = new SpeechDetector();
            return;
        }
        // Check pre-roll as well as speech and the endpoint pause. Never submit a truncated tail.
        if (this.vad.speaking && this.echoUntil && audio.currentTime < this.echoUntil + 0.32)
            this.overlap = true;
        if (!this.tooLong) this.speech.push(data);
        if (!this.vad.speaking && this.speech.length > 16) this.speech.shift();
        const length = this.speech.length * data.length;
        if (length >= maxSeconds * rate) {
            this.tooLong = true;
            this.speech = [];
        }
        if (!endpoint) return;
        const frames = this.speech;
        const unsafe = this.overlap || this.tooLong;
        this.speech = [];
        this.vad = new SpeechDetector();
        this.overlap = this.tooLong = false;
        if (unsafe) {
            this.update({
                note: frames.length
                    ? 'Overlapping speech skipped. Mute Lab voice and try again.'
                    : 'Too long. Try a shorter request.'
            });
            return;
        }
        const samples = new Float32Array(length);
        frames.forEach((frame, i) => samples.set(frame, i * data.length));
        void this.transcribe(wav(samples, rate));
    }

    private async transcribe(blob: Blob) {
        this.transcribing = true;
        this.update({ note: 'Transcribing microphone…' });
        const start = performance.now();
        try {
            const { text } = await this.api.request<{ text: string }>(
                'voice/transcribe',
                'POST',
                blob,
                this.abort.signal
            );
            if (!this.active()) return;
            this.report({ event: 'transcription', ms: Math.round(performance.now() - start) });
            const transcript = text.trim();
            this.update(
                transcript
                    ? { transcript, note: undefined }
                    : { note: 'No speech recognized. Try again.' }
            );
        } catch {
            this.stop('Transcription unavailable. Try Talk or type instead.');
        } finally {
            this.transcribing = false;
        }
    }

    dismiss() {
        if (this.active()) this.update({ transcript: undefined });
    }

    confirm(transcript: string) {
        if (!this.active() || !transcript || this.state.transcript !== transcript) return;
        this.dismiss();
        return crypto.randomUUID();
    }
}

import { DuplexLink, FrameClock, type Frame } from './duplex';
import { mobile, native, type Client, ApiError } from './api';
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
    jitterMs?: number;
    buffered?: number;
    dropped?: number;
    level?: number;
    renewals?: number;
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
    | {
          event:
              | 'capture'
              | 'playback'
              | 'transcription'
              | 'speech'
              | 'roundtrip'
              | 'jitter'
              | 'stream_ready';
          ms: number;
      }
    | { event: 'interruption' | 'overrun' | 'drop' | 'disconnect'; count: number }
    | { event: 'delegate'; turnId: string }
    | { event: 'quality'; rating: 1 | 2 | 3 | 4 | 5 };

export function supportsDuplex() {
    return (
        !!window.AudioContext &&
        (mobile
            ? !!window.__tarsDuplex
            : !!window.WebSocket && !!navigator.mediaDevices?.getUserMedia)
    );
}

const interrupted = 'Audio interrupted. Start a new session to reconnect.';

/** One user-authorized session. No session state or audio is written to storage. */
export class RealtimeAudio {
    private readId?: string;
    private state: LiveAudio = { ...idleAudio, phase: 'opening' };
    private readonly abort = new AbortController();
    private readonly pcm = new RealtimePcm();
    private readonly clips = new Set<AudioBufferSourceNode>();
    private audio?: AudioContext;
    private input?: MediaStream;
    private node?: AudioWorkletNode;
    private id?: string;
    private watchdog?: number;
    private readonly bridge = mobile ? window.__tarsDuplex : undefined;
    private link?: DuplexLink;
    private readonly clock = new FrameClock();
    private started = 0;
    private captured = false;
    private suppressUntil = 0;
    private ignoreBefore = 0;
    private lastDropReport = -Infinity;
    private dropCount = 0;
    private cursor = 0;
    private echoUntil = 0;
    private played = false;
    private interruptMs = 0;
    private interruptUntil = 0;
    private outputLevel = 0;
    private micLevel = 0;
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
            this.suppressUntil = this.echoUntil =
                audio.currentTime + 0.35 + (audio.outputLatency || 0);
            this.ignoreBefore = this.clock.next;
            if (this.active()) this.update({ reading: false });
        }
    }

    constructor(
        private api: Client,
        private render: (state: LiveAudio) => void,
        private prefs: { barge: boolean; haptic: boolean; sensitivity?: string } = {
            barge: true,
            haptic: false
        }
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
        this.ignoreBefore = this.clock.next;
        try {
            this.bridge?.flush();
        } catch {
            /* Activity teardown already revoked the output. */
        }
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
        this.readId = undefined;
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

        this.speech = [];
        this.link?.close();
        this.link = undefined;
        if (this.id) this.release(this.id);
        this.state = { ...idleAudio, error };
        this.render(this.state);
    }

    async start() {
        if (!this.active() || this.link) return;
        this.render(this.state);
        this.started = performance.now();
        try {
            if (!supportsDuplex()) throw Error();
            const link = (this.link = new DuplexLink(
                this.bridge,
                (reason) => {
                    this.report({ event: 'disconnect', count: 1 });
                    this.stop(
                        reason === 'permission'
                            ? 'Allow microphone access for TARS in Android settings and try again.'
                            : reason === 'busy'
                              ? 'Microphone or audio focus is busy. Close the other call and try again.'
                              : reason === 'unavailable'
                                ? 'Android audio is unavailable. Check the headset and try Classic.'
                                : 'Live audio disconnected. Tap to restart, or use Classic.'
                    );
                },
                (reply) => this.receive(reply),
                (pcm) => {
                    if (this.state.phase !== 'live') return;
                    try {
                        const data = decodeRealtimePcm(pcm, 480);
                        if (!data) throw Error();
                        this.capture(data, realtimeRate);
                    } catch {
                        this.stop(interrupted);
                    }
                }
            ));
            const audio = (this.audio = new AudioContext());
            await audio.resume();
            if (!this.active()) return;
            audio.onstatechange = () => {
                if (audio.state !== 'running') this.stop(interrupted);
            };
            if (this.bridge) await link.capture();
            else {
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
                const track = stream.getAudioTracks()[0];
                if (
                    !track ||
                    track.readyState === 'ended' ||
                    track.muted ||
                    track.getSettings().echoCancellation === false
                )
                    return this.stop('A working microphone with echo cancellation is required.');
                track.onended = track.onmute = () => this.stop(interrupted);
            }
            if (!this.active()) return;
            this.update({ mic: true });
            const { id } = await this.api.request<{ id: string }>('realtime/start', 'POST', {
                consent: true
            });
            if (typeof id !== 'string' || !/^([\da-f]{8}-)([\da-f]{4}-){3}[\da-f]{12}$/i.test(id))
                throw Error();
            if (!this.active()) return this.release(id);
            this.id = id;
            const { ticket } = await this.api.request<{ ticket: string }>(
                'realtime/ticket',
                'POST',
                { id },
                this.abort.signal
            );
            if (!this.active()) return;
            if (typeof ticket !== 'string' || !ticket) throw Error();
            await link.connect(id, ticket);
            if (!this.active()) return;
            this.report({
                event: 'stream_ready',
                ms: Math.round(performance.now() - this.started)
            });
            if (this.input) {
                const node = (this.node = new AudioWorkletNode(audio, 'capture', {
                    channelCount: 1,
                    channelCountMode: 'explicit'
                }));
                node.onprocessorerror = () => this.stop(interrupted);
                node.port.onmessage = ({ data }: MessageEvent<Float32Array>) =>
                    this.capture(data, audio.sampleRate);
                audio.createMediaStreamSource(this.input).connect(node);
                node.connect(audio.destination);
            }
            this.watchdog = window.setTimeout(this.stalled, 2000);
            this.update({ phase: 'live' });
            if (this.prefs.haptic) native({ type: 'haptic' });
        } catch {
            this.stop('Could not start live audio. Check microphone access and host availability.');
        }
    }

    private stalled = () => this.stop('Microphone stalled. Tap to restart.');

    private rms(samples: Float32Array) {
        let sum = 0;
        for (const sample of samples) sum += sample * sample;
        return Math.sqrt(sum / samples.length);
    }

    // Stop buffered output locally during a strong post-AEC interruption. The
    // microphone continues to feed Haru, never turning overlap into a command.
    private interrupt(data: Float32Array, rate: number, now: number) {
        if (
            !this.prefs.barge ||
            this.state.muted ||
            (now > this.cursor + 0.04 && now > this.interruptUntil)
        ) {
            this.interruptMs = 0;
            return;
        }
        const ms = (1000 * data.length) / rate;
        this.outputLevel *= Math.exp(-ms / 350);
        if (this.rms(data) < Math.max(0.045, this.outputLevel * 1.1)) {
            this.interruptMs = 0;
            return;
        }
        this.interruptMs += ms;
        const threshold =
            this.prefs.sensitivity === 'Quick'
                ? 60
                : this.prefs.sensitivity === 'Gentle'
                  ? 160
                  : 100;
        if (this.interruptMs < threshold) return;
        if (now >= this.interruptUntil) {
            this.silence();
            this.report({ event: 'interruption', count: 1 });
        }
        this.interruptUntil = now + 0.18;
        this.ignoreBefore = this.clock.next;
    }

    private capture(data: Float32Array, rate: number) {
        if (!this.active()) return;
        clearTimeout(this.watchdog);
        this.watchdog = window.setTimeout(this.stalled, 1500);
        try {
            if (!this.captured) {
                this.captured = true;
                this.report({ event: 'capture', ms: Math.round(performance.now() - this.started) });
            }
            const audio = this.audio!;
            if (this.reading || audio.currentTime < this.suppressUntil) data.fill(0);
            else this.interrupt(data, rate, audio.currentTime);
            this.micLevel = Math.max(this.micLevel * 0.9, this.rms(data));
            this.pcm.push(data, rate, (pcm) => this.enqueue(pcm));
            if (this.active()) this.detect(data, audio, rate);
        } catch {
            this.stop(interrupted);
        }
    }

    private enqueue(pcm: string) {
        const now = performance.now();
        if (this.clock.depth && now - this.clock.oldest > 2000) {
            this.report({ event: 'overrun', count: 1 });
            this.stop('No audio response for two seconds. Tap to restart.');
            return;
        }
        const seq = this.clock.push(now);
        if (seq === undefined) {
            this.drop(now);
            return;
        }
        this.link!.send({ seq, pcm });
    }

    private drop(now: number) {
        this.dropCount++;
        if (now - this.lastDropReport > 3000) {
            this.lastDropReport = now;
            this.report({ event: 'drop', count: this.dropCount });
        }
    }

    private receive(frame: Frame) {
        if (!this.active()) return;
        if (
            !Number.isFinite(frame.ms) ||
            frame.ms < 0 ||
            (frame.caption !== undefined && typeof frame.caption !== 'string')
        )
            throw Error();
        const elapsed = this.clock.receive(frame.seq, performance.now());
        const output = decodeRealtimePcm(frame.pcm);
        const suppress =
            this.reading ||
            frame.seq < this.ignoreBefore ||
            this.audio!.currentTime < Math.max(this.suppressUntil, this.interruptUntil) ||
            elapsed > 1000;
        if (!suppress && !this.state.muted && output?.some(Boolean))
            this.play(output, frame.pcm, elapsed);
        if (frame.seq % 38 === 0) {
            this.report({ event: 'roundtrip', ms: Math.round(elapsed) });
            this.report({ event: 'jitter', ms: Math.round(this.clock.jitter) });
        }
        this.update({
            frames: frame.seq + 1,
            late: this.state.late + Number(elapsed > frameMs),
            roundTripMs: Math.round(elapsed),
            engineMs: Math.round(frame.ms),
            jitterMs: Math.round(this.clock.jitter),
            buffered: this.clock.depth,
            dropped: this.dropCount,
            level: Math.min(
                1,
                Math.max(
                    this.micLevel,
                    !suppress && !this.state.muted && output ? this.rms(output) : 0
                ) * 6
            ),
            renewals: (this.state.renewals ?? 0) + Number(frame.renewed === true),
            caption: suppress
                ? this.state.caption
                : ((frame.renewed ? '' : this.state.caption) + (frame.caption ?? '')).slice(-350)
        });
    }

    private play(output: Float32Array, pcm: string, elapsed: number) {
        const audio = this.audio!;
        const now = audio.currentTime;
        if (this.cursor - now > (3 * frameMs) / 1000) {
            this.drop(performance.now());
            this.silence();
        }
        const at = Math.max(this.cursor, now + (this.bridge ? 0 : this.clock.lead / 1000));
        this.outputLevel = this.rms(output);
        if (this.bridge) this.bridge.play(pcm);
        else {
            const clip = audio.createBufferSource();
            clip.buffer = audio.createBuffer(1, output.length, realtimeRate);
            clip.buffer.getChannelData(0).set(output);
            clip.connect(audio.destination);
            clip.onended = () => {
                this.clips.delete(clip);
                clip.disconnect();
            };
            clip.start(at);
            this.clips.add(clip);
        }
        this.cursor = at + output.length / realtimeRate;
        this.echoUntil = this.cursor + 0.25 + (audio.outputLatency || 0);
        if (!this.played) {
            this.played = true;
            this.report({ event: 'playback', ms: Math.round(elapsed + (at - now) * 1000) });
        }
    }

    private detect(data: Float32Array, audio: AudioContext, rate: number) {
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
                    ? 'Overlapping speech skipped. Mute live voice and try again.'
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
            if (this.active())
                this.update({
                    note: 'Transcription unavailable. You can keep talking or type to Core.'
                });
        } finally {
            this.transcribing = false;
        }
    }

    dismiss() {
        if (this.active()) this.update({ transcript: undefined });
    }

    deliver(id: string, answer: string) {
        if (id !== this.readId) return;
        this.readId = undefined;
        if (answer && this.active()) void this.readAnswer(answer);
    }

    confirm(transcript: string, read = false) {
        if (!this.active() || !transcript || this.state.transcript !== transcript) return;
        this.dismiss();
        const id = crypto.randomUUID();
        this.readId = read ? id : undefined;
        return id;
    }
}

import { DuplexLink, FrameClock, type Frame } from './duplex';
import { mobile, native, type Client, ApiError } from './api';
import { NativeSpeaker } from './nativeSpeaker';
import { playSpeechStream } from './stream';
import { speechChunks } from './wav';
import { decodeRealtimePcm, frameMs, RealtimePcm, realtimeRate } from './realtimePcm';
import type { AudioPrefs } from './voice';

export interface LiveAudio {
    phase: 'opening' | 'live' | 'stopped';
    mic: boolean;
    reading?: boolean;
    readError?: boolean;
    muted: boolean;
    speaking?: boolean;
    playing?: boolean;
    tail?: boolean;
    transcript?: string;
    note?: string;
    error?: string;
    frames: number;
    late: number;
    engineMs?: number;
    roundTripMs?: number;
    jitterMs?: number;
    buffered?: number;
    level?: number;
}

export const idleAudio: LiveAudio = {
    phase: 'stopped',
    mic: false,
    muted: false,
    frames: 0,
    late: 0
};

type Diagnostic =
    | {
          event: 'capture' | 'speech' | 'roundtrip' | 'jitter' | 'stream_ready';
          ms: number;
      }
    | { event: 'interruption' | 'overrun' | 'disconnect'; count: number }
    | { event: 'delegate'; turnId: string }
    | { event: 'quality'; rating: 1 | 2 | 3 | 4 | 5 };

export function supportsDuplex() {
    return (
        !!window.AudioContext &&
        (mobile
            ? typeof window.__tarsDuplex?.play === 'function' &&
              typeof window.__tarsDuplex.flush === 'function'
            : !!window.WebSocket &&
              !!window.AudioWorkletNode &&
              !!navigator.mediaDevices?.getUserMedia)
    );
}

const silence = btoa('\0'.repeat(6400));
const interrupted = 'Audio interrupted. Start a new session to reconnect.';

/** One user-authorized session. No session state or audio is written to storage. */
export class RealtimeAudio {
    private readId?: string;
    private state: LiveAudio = { ...idleAudio, phase: 'opening' };
    private readonly abort = new AbortController();
    private pcm = new RealtimePcm();
    private discardReplies = 0;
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
    private echoUntil = 0;
    private overlapQuietMs = 0;
    private ambient = 0;
    private readonly mutedFrames = new Set<number>();
    private interruptMs = 0;
    private outputLevel = 0;
    private micLevel = 0;
    private lastFinal?: string;
    private reading?: AbortController;
    private meter?: AnalyserNode;
    private readonly output = new Float32Array(1024);

    constructor(
        private api: Client,
        private render: (state: LiveAudio) => void,
        private prefs: AudioPrefs,
        private submit: (source: RealtimeAudio, id: string, text: string) => void
    ) {}

    // Only the latest uninterrupted utterance can speak, once, on its original session.
    deliver(id: string, answer: string) {
        if (id !== this.readId) return;
        this.readId = undefined;
        if (answer && this.active() && !this.state.muted) void this.readAnswer(answer);
    }

    cancel(id: string) {
        if (this.readId === id) this.readId = undefined;
    }

    stopReading() {
        this.readId = undefined;
        this.reading?.abort();
    }

    private async readAnswer(answer: string) {
        if (this.reading || !this.audio || this.state.phase !== 'live') return;
        const control = (this.reading = new AbortController());
        const signal = AbortSignal.any([control.signal, this.abort.signal]);
        const audio = this.audio;
        const speed = parseFloat(this.prefs.speed);
        this.update({ reading: true, readError: false });
        const start = performance.now();
        const speaker = this.bridge
            ? new NativeSpeaker(this.bridge, speed, signal, (level) => {
                  this.outputLevel = level;
              })
            : undefined;
        let played = false,
            stream = true;
        const ready = () => {
            signal.throwIfAborted();
            if (played) return;
            played = true;
            this.outputLevel = 0;
            this.update({ playing: true });
            this.report({ event: 'speech', ms: Math.round(performance.now() - start) });
        };
        try {
            const meter = audio.createAnalyser();
            if (!speaker) this.meter = meter;
            meter.fftSize = this.output.length;
            for (const text of speechChunks(answer)) {
                signal.throwIfAborted();
                if (stream) {
                    try {
                        await playSpeechStream(this.api, text, signal, audio, {
                            ready,
                            speed,
                            speaker,
                            meter
                        });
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
                if (speaker) {
                    ready();
                    await speaker.push(buffer);
                    continue;
                }
                const source = audio.createBufferSource();
                source.buffer = buffer;
                source.playbackRate.value = speed;
                source.connect(meter);
                meter.connect(audio.destination);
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
                    meter.disconnect();
                }
            }
            await speaker?.drain();
        } catch {
            if (!signal.aborted) this.update({ readError: true });
        } finally {
            speaker?.close(!!this.state.readError);
            this.meter?.disconnect();
            this.meter = undefined;
            this.reading = undefined;
            if (played) this.echoUntil = audio.currentTime + 0.3 + (audio.outputLatency || 0);
            if (this.active()) this.update({ reading: false, playing: false, tail: played });
        }
    }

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

    // Keep the socket clock running with silence. Discard in-flight recognition,
    // partial resampling and any speech overlapping the return from mute.
    toggleMicrophone() {
        if (!this.active() || this.state.phase !== 'live') return;
        const mic = !this.state.mic;
        this.input?.getAudioTracks().forEach((track) => {
            track.enabled = mic;
        });
        this.pcm = new RealtimePcm();
        this.discardReplies = this.clock.depth;
        this.micLevel = 0;
        this.lastFinal = undefined;
        this.overlapQuietMs = 180;
        this.update({ mic, speaking: false, transcript: undefined, note: undefined });
    }

    toggleMute() {
        if (!this.active()) return;
        this.stopReading();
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
        if (this.audio) {
            this.audio.onstatechange = null;
            void this.audio.close().catch(() => {});
        }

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
                consent: true,
                stream: 2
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

    // The local post-AEC detector can stop speech, never authorize a turn. Keep
    // overlap and the speaker tail out of the recognizer even when barging in.
    private interrupt(level: number, ms: number) {
        if (this.state.playing && this.meter) {
            this.meter.getFloatTimeDomainData(this.output);
            this.outputLevel = Math.max(
                this.rms(this.output),
                this.outputLevel * Math.exp(-ms / 400)
            );
        }
        const threshold = this.state.playing ? Math.max(0.045, this.outputLevel * 1.1) : 0.018;
        if (level < threshold || (this.state.playing && !this.prefs.barge)) {
            this.interruptMs = 0;
            return;
        }
        this.interruptMs += ms;
        const delay =
            this.prefs.sensitivity === 'Quick'
                ? 60
                : this.prefs.sensitivity === 'Gentle'
                  ? 160
                  : 100;
        if (this.interruptMs < delay) return;
        if (this.reading && !this.reading.signal.aborted)
            this.report({ event: 'interruption', count: 1 });
        this.stopReading();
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
            if (!this.state.mic) {
                data.fill(0);
                this.pcm.push(data, rate, (pcm) => this.enqueue(pcm, true));
                return;
            }
            const level = this.rms(data);
            this.micLevel = Math.max(this.micLevel * 0.9, level);
            const elapsed = (1000 * data.length) / rate;
            this.interrupt(level, elapsed);
            const echo = !!this.state.playing || this.audio!.currentTime < this.echoUntil;
            // Learn quiet room noise only before playback. A steady mic offset must
            // not hold the gate shut, and overlapping speech cannot raise the floor.
            if (!echo && !this.overlapQuietMs && !this.state.speaking && level < 0.012) {
                this.ambient += (level - this.ambient) * (1 - Math.exp(-elapsed / 240));
            }
            // A negation may have been lost to echo cancellation. Discard the entire
            // overlapping utterance, not just its prefix, until a fresh quiet gap.
            const threshold = Math.min(0.016, Math.max(0.004, this.ambient * 1.6));
            if ((echo || this.overlapQuietMs > 0) && level >= threshold) {
                this.overlapQuietMs = 820;
            } else if (this.overlapQuietMs > 0) {
                this.overlapQuietMs = Math.max(0, this.overlapQuietMs - elapsed);
            }
            const muted = echo || this.overlapQuietMs > 0;
            // Zero samples before resampling too: a 133 ms frame can straddle the tail.
            if (muted) data.fill(0);
            else if (this.state.tail) this.update({ tail: false });
            this.pcm.push(data, rate, (pcm) => this.enqueue(pcm, muted));
        } catch {
            this.stop(interrupted);
        }
    }

    private enqueue(pcm: string, muted: boolean) {
        const seq = this.clock.push(performance.now());
        if (seq === undefined) {
            // A missing word could change the meaning of an automatic submission.
            this.report({ event: 'overrun', count: 1 });
            this.stop('Audio fell behind. Check the connection and start again.');
            return;
        }
        if (muted) this.mutedFrames.add(seq);
        this.link!.send({ seq, pcm: muted ? silence : pcm, muted });
    }

    private receive(frame: Frame) {
        if (!this.active()) return;
        if (
            !Number.isFinite(frame.ms) ||
            frame.ms < 0 ||
            frame.pcm !== '' ||
            typeof frame.speaking !== 'boolean' ||
            (frame.skipped !== undefined && typeof frame.skipped !== 'boolean') ||
            [frame.partial, frame.final].some(
                (v) => v !== undefined && (typeof v !== 'string' || v.length > 32000)
            )
        )
            throw Error();
        const elapsed = this.clock.receive(frame.seq, performance.now());
        const muted =
            this.mutedFrames.delete(frame.seq) || this.discardReplies > 0 || !this.state.mic;
        if (this.discardReplies > 0) this.discardReplies--;
        if (frame.seq % 38 === 0) {
            this.report({ event: 'roundtrip', ms: Math.round(elapsed) });
            this.report({ event: 'jitter', ms: Math.round(this.clock.jitter) });
        }
        const update: Partial<LiveAudio> = {
            frames: frame.seq + 1,
            late: this.state.late + Number(elapsed > frameMs),
            roundTripMs: Math.round(elapsed),
            engineMs: Math.round(frame.ms),
            jitterMs: Math.round(this.clock.jitter),
            buffered: this.clock.depth,
            level: Math.min(
                1,
                Math.max(this.micLevel, this.state.playing ? this.outputLevel : 0) * 6
            )
        };
        if (!muted && !this.state.playing && this.audio!.currentTime >= this.echoUntil) {
            const final = frame.final?.trim();
            const partial = frame.partial?.trim();
            update.speaking = frame.speaking;
            if (frame.skipped) {
                this.stopReading();
                update.transcript = undefined;
                update.note = 'Speech skipped. Try a shorter phrase.';
            } else if (final) {
                update.transcript = update.note = undefined;
                if (final !== this.lastFinal) {
                    this.stopReading();
                    this.lastFinal = final;
                    update.speaking = false;
                    update.readError = false;
                    const id = crypto.randomUUID();
                    if (!this.state.muted) this.readId = id;
                    this.submit(this, id, final);
                }
            } else if (frame.speaking || partial) {
                this.stopReading();
                this.lastFinal = undefined;
                update.note = undefined;
                if (partial) update.transcript = partial;
            }
        }
        this.update(update);
    }
}

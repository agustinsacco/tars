import { AudioWindow } from './frameClock';
import { TurnGate, matchesPlayback } from './turnGate';
import { DuplexLink, type Frame } from './duplex';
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

export const playbackEvents = [
    'playback_pending',
    'playback_prepare',
    'playback_wait',
    'playback_fallback',
    'playback_web',
    'playback_native',
    'playback_drained',
    'playback_estimated',
    'playback_failed',
    'playback_cancel_speech',
    'playback_cancel_superseded',
    'playback_cancel_skipped',
    'playback_cancel_muted',
    'playback_cancel_interrupt',
    'playback_cancel_overlap',
    'playback_cancel_session',
    'playback_cancel_work',
    'playback_cancel_empty'
] as const;
type PlaybackEvent = (typeof playbackEvents)[number];
type PlaybackCancel = Extract<PlaybackEvent, `playback_cancel_${string}`>;

type Diagnostic =
    | { event: PlaybackEvent | 'playback_end'; turnId: string; ms?: number }
    | {
          event: 'capture' | 'speech' | 'roundtrip' | 'jitter' | 'stream_ready';
          ms: number;
      }
    | {
          event:
              | 'interruption'
              | 'overrun'
              | 'disconnect'
              | 'audio_backlog'
              | 'audio_recovered'
              | 'capture_gap'
              | 'ack_gap'
              | 'mic_ready'
              | 'overlap'
              | 'speech_to_ready'
              | 'echo_skipped';
          count?: number;
          ms?: number;
      }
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
    private playback?: { id: string; answer?: string };
    private checkSpeechAfter?: number;
    private resumePlayback?: () => void;
    private aboveThreshold = false;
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
    private readonly window = new AudioWindow();
    private readonly gate = new TurnGate();
    private started = 0;
    private captured = false;
    private lastCapture = 0;
    private lastVoice = 0;
    private speechEnd = 0;
    private playbackEnd = 0;
    private reply = '';
    private resumeQuiet = 0;
    private quietAfter?: number;
    private lastAck = 0;
    private suppressed = 0;
    private readonly mutedFrames = new Set<number>();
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
        private submit: (source: RealtimeAudio, id: string, text: string, overlap: boolean) => void
    ) {}

    // Only the latest uninterrupted utterance can speak, once, on its original session.
    deliver(id: string, answer: string) {
        if (id !== this.playback?.id || this.playback.answer || !this.active()) return;
        if (!answer.trim()) return this.stopReading('playback_cancel_empty');
        this.playback.answer = answer;
        this.preparePlayback();
    }

    cancel(id: string) {
        if (this.playback?.id === id) this.stopReading('playback_cancel_work');
    }

    stopReading(reason: PlaybackCancel = 'playback_cancel_interrupt') {
        if (this.playback) this.report({ event: reason, turnId: this.playback.id });
        this.playback = undefined;
        this.reading?.abort();
        this.clearSpeechCheck();
    }

    private clearSpeechCheck() {
        this.checkSpeechAfter = undefined;
        this.resumePlayback?.();
        this.resumePlayback = undefined;
    }

    // A superseded synthesis may still be unwinding. Never drop the new answer or run two readers.
    private preparePlayback() {
        if (this.reading || !this.playback?.answer || !this.active()) return;
        void this.readAnswer(this.playback.id, this.playback.answer);
    }

    private async readAnswer(turnId: string, answer: string) {
        if (!this.audio || this.state.phase !== 'live') return;
        this.report({ event: 'playback_prepare', turnId });
        const control = (this.reading = new AbortController());
        const signal = AbortSignal.any([control.signal, this.abort.signal]);
        const audio = this.audio;
        const speed = parseFloat(this.prefs.speed);
        this.update({ reading: true, readError: false });
        const start = performance.now();
        let speaker: NativeSpeaker | undefined;
        let audible = 0;
        const speechEnd = this.speechEnd;
        let played = false,
            stream = true;
        const ready = async () => {
            signal.throwIfAborted();
            if (played) return;
            if (this.checkSpeechAfter !== undefined) {
                this.report({ event: 'playback_wait', turnId });
                await new Promise<void>((resolve) => (this.resumePlayback = resolve));
            }
            this.active();
            signal.throwIfAborted();
            played = true;
            audible = performance.now();
            this.reply = answer;
            this.outputLevel = 0;
            this.gate.reset();
            this.playbackEnd = 0;
            this.lastVoice = 0;
            this.suppressed = 0;
            this.resetInput();
            signal.throwIfAborted();
            if (speechEnd)
                this.report({ event: 'speech_to_ready', ms: Math.round(audible - speechEnd) });
            this.update({ playing: true });
            this.report({ event: speaker ? 'playback_native' : 'playback_web', turnId });
            this.report({ event: 'speech', ms: Math.round(performance.now() - start) });
        };
        try {
            speaker = this.bridge
                ? new NativeSpeaker(this.bridge, speed, signal, (level) => {
                      this.outputLevel = level;
                  })
                : undefined;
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
                        this.report({ event: 'playback_fallback', turnId });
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
                await ready();
                signal.throwIfAborted();
                if (speaker) {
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
                    });
                } finally {
                    signal.removeEventListener('abort', cancel);
                    source.disconnect();
                    meter.disconnect();
                }
            }
            const drained = speaker ? await speaker.drain() : true;
            signal.throwIfAborted();
            this.report({ event: drained ? 'playback_drained' : 'playback_estimated', turnId });
        } catch {
            if (!signal.aborted) {
                this.report({ event: 'playback_failed', turnId });
                this.update({ readError: true });
            }
        } finally {
            if (this.playback?.id === turnId) this.playback = undefined;
            speaker?.close(!!this.state.readError);
            this.meter?.disconnect();
            this.meter = undefined;
            this.reading = undefined;
            if (!this.active()) return;
            if (played) {
                this.playbackEnd = performance.now();
                this.report({
                    event: 'playback_end',
                    turnId,
                    ms: Math.round(this.playbackEnd - audible)
                });
                this.gate.tail(this.bridge ? 0 : (audio.outputLatency || 0) * 1000);
            }
            this.update({ reading: false, playing: false, tail: this.gate.guarded });
            this.preparePlayback();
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
        this.window.clear();
        this.lastCapture = 0;
        this.resetInput();
        if (this.abort.signal.aborted) return;
        this.gate.reset();
        this.lastVoice = this.playbackEnd = 0;
        this.micLevel = 0;
        this.lastFinal = undefined;
        this.resumeQuiet = 180;
        this.update({ mic, speaking: false, transcript: undefined, note: undefined });
    }

    toggleMute() {
        if (!this.active()) return;
        this.stopReading('playback_cancel_muted');
        this.update({ muted: !this.state.muted });
    }

    private release(id: string) {
        void this.api.request('realtime/stop', 'POST', { id }).catch(() => {});
    }

    stop(error?: string) {
        if (this.abort.signal.aborted) return;
        this.stopReading('playback_cancel_session');
        this.abort.abort();
        this.window.clear();
        this.gate.reset();
        this.pcm = new RealtimePcm();
        this.reply = '';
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
                                ? 'Android audio is unavailable. Check the headset or open Settings → Advanced for Classic.'
                                : 'Live audio disconnected. Restart audio or use Classic in Settings → Advanced.'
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

    private resetInput() {
        this.pcm = new RealtimePcm();
        this.discardReplies = this.window.depth;
        this.quietAfter = undefined;
        this.aboveThreshold = false;
        this.clearSpeechCheck();
        // Reset even if playback or mute is shorter than one complete frame.
        this.enqueue(silence, true);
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
            const now = performance.now();
            if (this.lastCapture && now - this.lastCapture > 120)
                this.report({ event: 'capture_gap', ms: Math.round(now - this.lastCapture) });
            this.lastCapture = now;
            const level = this.rms(data);
            this.micLevel = Math.max(this.micLevel * 0.9, level);
            const elapsed = (1000 * data.length) / rate;
            if (this.resumeQuiet > 0) {
                this.resumeQuiet =
                    level >= this.gate.threshold ? 180 : Math.max(0, this.resumeQuiet - elapsed);
                this.pcm.push(data.fill(0), rate, (pcm) => this.enqueue(pcm, true));
                return;
            }
            if (this.state.playing && this.meter) {
                this.meter.getFloatTimeDomainData(this.output);
                this.outputLevel = Math.max(
                    this.rms(this.output),
                    this.outputLevel * Math.exp(-elapsed / 180)
                );
            }
            const delay =
                this.prefs.sensitivity === 'Quick'
                    ? 60
                    : this.prefs.sensitivity === 'Gentle'
                      ? 160
                      : 100;
            const step = this.gate.step(
                data,
                elapsed,
                level,
                !!this.state.playing,
                this.outputLevel,
                delay,
                this.prefs.barge
            );
            if (!step.pass) {
                this.suppressed++;
                this.pcm.push(new Float32Array(data.length), rate, (pcm) =>
                    this.enqueue(pcm, true)
                );
                return;
            }
            if (step.prefix) {
                if (this.reading && !this.reading.signal.aborted) {
                    this.report({ event: 'interruption', count: 1 });
                    this.stopReading('playback_cancel_overlap');
                }
                this.report({
                    event: 'overlap',
                    ms: Math.round(step.detectionMs ?? 0),
                    count: step.prefix.length
                });
                this.pcm = new RealtimePcm();
                this.lastFinal = undefined;
            }
            if (this.playbackEnd) {
                this.report({
                    event: 'mic_ready',
                    ms: Math.round(now - this.playbackEnd),
                    count: this.suppressed
                });
                this.playbackEnd = 0;
                this.update({ tail: false });
            }
            if (level >= this.gate.threshold) {
                this.lastVoice = now;
                // Energy alone also catches taps and background noise. Keep capturing through
                // the partial frame and two full recognizer onset frames before starting audio.
                // Freeze that fence once waiting so repeated local spikes cannot starve the reply.
                if (
                    this.playback &&
                    !this.state.playing &&
                    !this.aboveThreshold &&
                    !this.resumePlayback
                )
                    this.checkSpeechAfter = this.window.nextSequence + 2;
                this.aboveThreshold = true;
            } else this.aboveThreshold = false;
            // Wait for an idle recognition result captured *after* the quiet interval,
            // even on a phone that always has several replies in flight.
            if (step.quiet) this.quietAfter ??= this.window.nextSequence;
            else this.quietAfter = undefined;
            for (const chunk of step.prefix ?? [data])
                this.pcm.push(chunk, rate, (pcm) => this.enqueue(pcm, false));
        } catch {
            this.stop(interrupted);
        }
    }

    private transmit = (seq: number, pcm: string, muted: boolean) => {
        if (muted) this.mutedFrames.add(seq);
        this.link!.send({ seq, pcm: muted ? silence : pcm, muted });
    };
    private overrun() {
        this.report({ event: 'overrun', count: 1 });
        this.stop('Audio stalled. Start live audio again.');
    }
    private enqueue(pcm: string, muted: boolean) {
        if (this.abort.signal.aborted) return;
        const now = performance.now();
        const queued = this.window.queued;
        if (!this.window.push(pcm, muted, now, this.transmit)) return this.overrun();
        if (!queued && this.window.queued)
            this.report({
                event: 'audio_backlog',
                count: this.window.clock.depth,
                ms: Math.round(now - this.window.clock.oldest!)
            });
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
        const now = performance.now();
        if (this.lastAck && now - this.lastAck > 400)
            this.report({
                event: 'ack_gap',
                ms: Math.round(now - this.lastAck),
                count: this.window.depth
            });
        this.lastAck = now;
        const sample = this.window.receive(frame.seq, now, this.transmit);
        if (!sample) return this.overrun();
        const { elapsed, recovered } = sample;
        if (recovered)
            this.report({ event: 'audio_recovered', count: recovered, ms: Math.round(elapsed) });
        const muted =
            this.mutedFrames.delete(frame.seq) || this.discardReplies > 0 || !this.state.mic;
        if (this.discardReplies > 0) this.discardReplies--;
        if (frame.seq % 38 === 0) {
            this.report({ event: 'roundtrip', ms: Math.round(elapsed) });
            this.report({ event: 'jitter', ms: Math.round(this.window.clock.jitter) });
        }
        const update: Partial<LiveAudio> = {
            frames: frame.seq + 1,
            late: this.state.late + Number(elapsed > frameMs),
            roundTripMs: Math.round(elapsed),
            engineMs: Math.round(frame.ms),
            jitterMs: Math.round(this.window.clock.jitter),
            buffered: this.window.depth,
            level: Math.min(
                1,
                Math.max(this.micLevel, this.state.playing ? this.outputLevel : 0) * 6
            )
        };
        if (!muted && !this.state.playing && !this.gate.guarded) {
            const final = frame.final?.trim();
            const partial = frame.partial?.trim();
            update.speaking = frame.speaking;
            if (frame.skipped) {
                this.stopReading('playback_cancel_skipped');
                update.transcript = undefined;
                update.note = 'Speech skipped. Try a shorter phrase.';
            } else if (final) {
                update.transcript = update.note = undefined;
                const overlap = this.gate.overlap;
                this.gate.finish();
                if (overlap && matchesPlayback(final, this.reply)) {
                    this.report({ event: 'echo_skipped', count: 1 });
                    update.speaking = false;
                } else if (final !== this.lastFinal) {
                    this.stopReading('playback_cancel_superseded');
                    this.lastFinal = final;
                    update.speaking = false;
                    update.readError = false;
                    const id = crypto.randomUUID();
                    if (!this.state.muted) {
                        this.playback = { id };
                        // A correction can already be in flight when the previous final arrives.
                        if (this.aboveThreshold)
                            this.checkSpeechAfter = this.window.nextSequence + 2;
                    }
                    this.report({
                        event: this.state.muted ? 'playback_cancel_muted' : 'playback_pending',
                        turnId: id
                    });
                    this.speechEnd = this.lastVoice;
                    this.lastVoice = 0;
                    this.submit(this, id, final, overlap);
                }
            } else if (frame.speaking || partial) {
                this.stopReading('playback_cancel_speech');
                this.lastFinal = undefined;
                update.note = undefined;
                if (partial) update.transcript = partial;
            } else if (this.checkSpeechAfter !== undefined && frame.seq >= this.checkSpeechAfter) {
                this.clearSpeechCheck();
            } else if (
                this.quietAfter !== undefined &&
                frame.seq >= this.quietAfter &&
                this.gate.overlap
            ) {
                this.gate.finish();
                this.resetInput();
            }
        }
        this.update(update);
    }
}

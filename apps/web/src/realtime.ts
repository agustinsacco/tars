import { AudioWindow } from './frameClock';
import { TurnGate } from './turnGate';
import { asksForSilence, isAside, matchesPlayback, takesTheFloor } from './hearing';
import { Replies, type Line, type SpokenPart } from './replies';
import { speakingRate, stretchBuffer } from './stretch';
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
              | 'speech_to_answer'
              | 'noise_ignored'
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
    private readonly replies = new Replies();
    /** Being read aloud, and the phrase of it that has sound now. */
    private line?: Line;
    private phrase?: { before: number; text: string; at: number };
    private said = '';
    /** The owner is talking or about to. No reply starts until they finish. */
    private floor = false;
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
    private answered = true;
    private overlapAt = 0;
    private volume = 1;
    private fader?: GainNode;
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

    /** What the host wants said for a turn so far. Reads it aloud as soon as the owner is quiet. */
    hear(id: string, parts: readonly SpokenPart[], done: boolean) {
        if (!this.replies.has(id) || !this.active()) return;
        if (done && !parts.length) return this.cancel(id, 'playback_cancel_empty');
        this.replies.update(id, parts, done);
        this.preparePlayback();
    }

    cancel(id: string, reason: PlaybackCancel = 'playback_cancel_work') {
        if (!this.replies.has(id)) return;
        this.report({ event: reason, turnId: id });
        this.replies.close(id);
        if (this.line?.id === id) this.reading?.abort();
    }

    private unread(turns: string[], event: PlaybackCancel) {
        for (const turnId of turns) this.report({ event, turnId });
    }

    /** The owner tapped to stop this reply, muted replies or ended the session. */
    stopReading(reason: PlaybackCancel = 'playback_cancel_interrupt') {
        if (this.line) this.cancel(this.line.id, reason);
        this.reading?.abort();
    }

    // The owner is talking. Stop at once, but keep what they did not hear: if this turns out to be
    // nothing, TARS goes on from that sentence.
    private yieldFloor(reason: PlaybackCancel = 'playback_cancel_speech') {
        this.floor = true;
        // A reply that has no sound yet waits in begin().
        if (!this.state.playing || this.reading?.signal.aborted) return;
        this.report({ event: 'interruption', count: 1 });
        if (this.line) {
            this.report({ event: reason, turnId: this.line.id });
            this.replies.heard(this.line, this.lineHeard(12));
        }
        this.reading?.abort();
    }

    private get blocked() {
        return this.floor || this.checkSpeechAfter !== undefined;
    }

    private resume() {
        if (this.blocked) return;
        this.resumePlayback?.();
        this.resumePlayback = undefined;
        this.preparePlayback();
    }

    /** How much of the current line the owner can have heard, at a speaking rate in characters. */
    private lineHeard(perSecond: number) {
        if (!this.phrase) return 0;
        const { before, text, at } = this.phrase;
        const seconds = (performance.now() - at) / 1000;
        return before + Math.min(text.length, Math.floor(seconds * perSecond * this.rate));
    }

    /** What TARS said just now. Words it has not reached yet cannot be its echo. */
    private get played() {
        const line =
            this.line && this.phrase ? this.line.text.slice(0, this.lineHeard(24) + 12) : '';
        return (this.said + ' ' + line).slice(-400);
    }

    private get rate() {
        return speakingRate(this.prefs.speed);
    }

    private setVolume(level: number) {
        this.volume = level;
        if (this.fader && this.audio)
            this.fader.gain.setTargetAtTime(level, this.audio.currentTime, 0.03);
    }

    // A stopped synthesis may still be unwinding. Never drop the next line or run two readers.
    private preparePlayback() {
        if (this.reading || this.floor || this.state.muted || !this.active()) return;
        if (this.audio && this.state.phase === 'live' && this.replies.next())
            void this.read(this.audio);
    }

    private async read(audio: AudioContext) {
        const control = (this.reading = new AbortController());
        const signal = AbortSignal.any([control.signal, this.abort.signal]);
        const speed = this.rate;
        this.update({ reading: true, readError: false });
        let start = performance.now();
        let speaker: NativeSpeaker | undefined;
        let audible = 0;
        let stream = true;
        let turnId = '';
        /** Runs when a phrase has sound. The first one also closes the microphone gate. */
        const begin = async (line: Line, before: number, text: string) => {
            signal.throwIfAborted();
            if (!audible) {
                if (this.blocked) {
                    this.report({ event: 'playback_wait', turnId });
                    await new Promise<void>((resolve) => {
                        this.resumePlayback = resolve;
                        signal.addEventListener('abort', () => resolve(), { once: true });
                    });
                }
                this.active();
                signal.throwIfAborted();
                audible = performance.now();
                this.outputLevel = 0;
                this.setVolume(1);
                this.gate.reset();
                this.playbackEnd = 0;
                this.lastVoice = 0;
                this.suppressed = 0;
                this.resetInput();
                signal.throwIfAborted();
                this.update({ playing: true });
                this.report({ event: speaker ? 'playback_native' : 'playback_web', turnId });
                this.report({ event: 'speech', ms: Math.round(audible - start) });
            }
            this.phrase = { before, text, at: performance.now() };
            if (before) return;
            this.replies.begin(line);
            if (this.speechEnd && !line.progress) {
                const ms = Math.round(performance.now() - this.speechEnd);
                this.report({ event: 'speech_to_answer', ms });
            }
            if (this.speechEnd && !this.answered) {
                const ms = Math.round(performance.now() - this.speechEnd);
                this.report({ event: 'speech_to_ready', ms });
                this.answered = true;
            }
            if (!line.progress) this.speechEnd = 0;
        };
        const meter = audio.createAnalyser();
        const fader = audio.createGain();
        try {
            if (this.bridge)
                speaker = new NativeSpeaker(
                    this.bridge,
                    signal,
                    (level) => {
                        this.outputLevel = level;
                    },
                    () => this.volume
                );
            else {
                this.meter = meter;
                this.fader = fader;
                fader.connect(audio.destination);
            }
            meter.fftSize = this.output.length;
            for (let line = this.replies.next(); line; line = this.replies.next()) {
                const current = (this.line = line);
                if (turnId !== current.id) {
                    turnId = current.id;
                    this.report({ event: 'playback_prepare', turnId });
                }
                start = performance.now();
                let before = 0;
                for (const text of speechChunks(current.text)) {
                    signal.throwIfAborted();
                    const from = before;
                    before += text.length + 1;
                    let started = false;
                    const ready = async () => {
                        await begin(current, from, text);
                        started = true;
                    };
                    if (stream) {
                        try {
                            await playSpeechStream(this.api, text, signal, audio, {
                                ready,
                                speed,
                                speaker,
                                meter,
                                output: fader
                            });
                            continue;
                        } catch (error) {
                            if (
                                started ||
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
                    const buffer = stretchBuffer(audio, await audio.decodeAudioData(bytes), speed);
                    await ready();
                    signal.throwIfAborted();
                    if (speaker) {
                        await speaker.push(buffer);
                        continue;
                    }
                    const source = audio.createBufferSource();
                    source.buffer = buffer;
                    source.connect(meter);
                    meter.connect(fader);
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
                signal.throwIfAborted();
                this.replies.heard(current);
                this.said = (this.said + ' ' + current.text).slice(-400);
                this.phrase = undefined;
            }
            const drained = speaker ? await speaker.drain() : true;
            signal.throwIfAborted();
            this.report({ event: drained ? 'playback_drained' : 'playback_estimated', turnId });
        } catch {
            if (!signal.aborted) {
                this.report({ event: 'playback_failed', turnId });
                // The answer can still work when a line about progress did not.
                if (this.line?.progress) this.replies.heard(this.line);
                else {
                    if (this.line) this.replies.close(this.line.id);
                    this.update({ readError: true });
                }
            } else if (this.line) this.said = this.played;
        } finally {
            speaker?.close(!!this.state.readError);
            meter.disconnect();
            fader.disconnect();
            this.meter = this.fader = this.phrase = this.line = undefined;
            this.setVolume(1);
            this.reading = undefined;
            if (!this.active()) return;
            if (audible) {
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
        this.resume();
        this.update({ mic, speaking: false, transcript: undefined, note: undefined });
    }

    toggleMute() {
        if (!this.active()) return;
        this.stopReading('playback_cancel_muted');
        this.unread(this.replies.clear(), 'playback_cancel_muted');
        this.update({ muted: !this.state.muted });
    }

    private release(id: string) {
        void this.api.request('realtime/stop', 'POST', { id }).catch(() => {});
    }

    stop(error?: string) {
        if (this.abort.signal.aborted) return;
        this.stopReading('playback_cancel_session');
        this.unread(this.replies.clear(), 'playback_cancel_session');
        this.abort.abort();
        this.window.clear();
        this.gate.reset();
        this.pcm = new RealtimePcm();
        this.said = '';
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
        this.floor = false;
        this.checkSpeechAfter = undefined;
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
                // A sound, not yet a voice. Speak softer until recognition finds words in it.
                if (this.state.playing) this.setVolume(0.4);
                this.overlapAt = this.window.nextSequence;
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
                    this.replies.waiting &&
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
        if (!muted && !this.gate.guarded && (!this.state.playing || this.gate.overlap))
            this.recognize(frame, update);
        this.update(update);
    }

    private recognize(frame: Frame, update: Partial<LiveAudio>) {
        const final = frame.final?.trim();
        const partial = frame.partial?.trim() ?? '';
        const { overlap } = this.gate;
        if (frame.skipped) {
            this.yieldFloor('playback_cancel_skipped');
            update.speaking = false;
            update.transcript = undefined;
            update.note = 'Speech skipped. Try a shorter phrase.';
        } else if (final) {
            update.speaking = false;
            update.transcript = update.note = undefined;
            const { played } = this;
            // A short answer to a question TARS just asked can repeat one of its words.
            const asked = played.trimEnd().endsWith('?') && final.split(/\s+/u).length < 3;
            // "Para" is a common word in a Spanish reply. On its own it asks TARS to stop.
            const echo = !asked && !asksForSilence(final) && matchesPlayback(final, played);
            if (overlap && echo) {
                this.report({ event: 'echo_skipped', count: 1 });
                this.dismiss();
            } else if (this.state.playing && !asked && isAside(final)) this.dismiss();
            else if (final === this.lastFinal) this.dismiss();
            else this.request(final, overlap);
        } else if (partial) {
            update.speaking = true;
            const needed = this.prefs.sensitivity === 'Gentle' ? 2 : 1;
            // Before a reply has sound, waiting costs nothing. Over a reply, be sure first.
            if (this.state.playing && !takesTheFloor(partial, this.played, needed)) return;
            this.yieldFloor();
            this.lastFinal = undefined;
            update.note = undefined;
            update.transcript = partial;
        } else if (this.state.playing) {
            // The recognizer needs a moment to find words. After that it was only a sound.
            if (frame.seq < this.overlapAt + 6) return;
            this.setVolume(1);
            if (frame.speaking) return;
            this.report({ event: 'noise_ignored', count: 1 });
            this.gate.ignore();
            this.dismiss();
        } else {
            update.speaking = false;
            if (!frame.speaking) this.floor = false;
            const fence = this.checkSpeechAfter;
            if (fence !== undefined && frame.seq >= fence + (frame.speaking ? 4 : 0))
                this.checkSpeechAfter = undefined;
            if (this.quietAfter !== undefined && frame.seq >= this.quietAfter && overlap) {
                this.gate.finish();
                this.resetInput();
            }
            this.resume();
        }
    }

    /** What the microphone heard was not for TARS. Carry on where the owner stopped hearing it. */
    private dismiss() {
        this.gate.finish();
        this.setVolume(1);
        if (this.state.playing) this.resetInput();
        this.floor = false;
        this.resume();
    }

    private request(text: string, overlap: boolean) {
        this.gate.finish();
        this.yieldFloor();
        this.lastFinal = text;
        this.update({ readError: false });
        const id = crypto.randomUUID();
        const unread = asksForSilence(text) ? this.replies.clear() : [];
        if (!this.state.muted) unread.push(...this.replies.open(id));
        this.unread(unread, 'playback_cancel_superseded');
        // A line without sound yet belongs to an older moment. Decide again what comes first.
        this.reading?.abort();
        this.report({
            event: this.state.muted ? 'playback_cancel_muted' : 'playback_pending',
            turnId: id
        });
        this.speechEnd = this.lastVoice;
        this.answered = false;
        this.lastVoice = 0;
        this.floor = false;
        // A correction can already be in flight when this text arrives.
        this.checkSpeechAfter = this.aboveThreshold ? this.window.nextSequence + 2 : undefined;
        this.submit(this, id, text, overlap || unread.length > 0);
    }
}

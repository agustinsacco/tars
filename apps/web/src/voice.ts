import { ApiError, type Client, native } from './api';
import { playSpeechStream } from './stream';
import { speakingRate, stretchBuffer } from './stretch';
import { maxSeconds, speechChunks, SpeechDetector, wav } from './wav';

export interface AudioPrefs {
    haptic: boolean;
    barge: boolean;
    sensitivity?: 'Gentle' | 'Balanced' | 'Quick';
    speed: string;
}
export type Mode = 'dialogue' | 'dictation' | 'mic test' | 'local clip';
export type Phase =
    | 'opening'
    | 'listening'
    | 'transcribing'
    | 'checking'
    | 'preparing'
    | 'speaking'
    | 'muted'
    | 'reply'
    | 'error';
export interface Stage {
    mode: Mode;
    phase: Phase;
    continuous: boolean;
    mic: boolean;
    text: string;
    analyser?: AnalyserNode;
}

/** One foreground session. The epoch fences delayed permission, network and decode results. */
export class Voice {
    private epoch = 0;
    private audio?: AudioContext;
    private input?: MediaStream;
    private node?: AudioWorkletNode;
    private inputMeter?: AnalyserNode;
    private clip?: AudioBufferSourceNode;
    private abort = new AbortController();
    private streaming = false;
    private timer?: number;
    private frames: Float32Array[] = [];
    private vad = new SpeechDetector();
    private stage?: Stage;
    constructor(
        private api: Client,
        private render: (stage?: Stage) => void,
        private transcript: (text: string, dictate: boolean) => void,
        public prefs: AudioPrefs
    ) {}
    get active() {
        return this.stage;
    }
    private show(phase: Phase, text = '', analyser?: AnalyserNode) {
        const { mode, continuous } = this.stage!;
        const mic = !!this.input?.getAudioTracks()[0]?.enabled;
        this.stage = { mode, continuous, mic, phase, text, analyser };
        this.render(this.stage);
    }
    private haptic() {
        if (this.prefs.haptic) native({ type: 'haptic' });
    }
    private audioActive = false;
    private focus(active: boolean) {
        if (active === this.audioActive) return;
        this.audioActive = active;
        native({ type: 'audio', active });
    }
    private cut() {
        this.abort.abort();
        this.abort = new AbortController();
        if (this.clip) {
            this.clip.onended = null;
            this.clip.stop();
            this.clip.disconnect();
            this.stage?.analyser?.disconnect();
            this.clip = undefined;
        }
    }
    // Keep a single permission grant and native audio route for the whole dialogue.
    // Disabled tracks supply silence; don't collect worklet messages between turns.
    private pauseInput() {
        clearTimeout(this.timer);
        if (this.node) this.node.port.onmessage = null;
        this.input?.getAudioTracks().forEach((track) => (track.enabled = false));
        this.frames = [];
    }
    private release() {
        this.pauseInput();
        if (this.node) {
            this.node.onprocessorerror = null;
            this.node.disconnect();
            this.node = undefined;
        }
        this.input?.getTracks().forEach((track) => {
            track.onended = track.onmute = null;
            track.stop();
        });
        this.input = undefined;
        this.focus(false);
        this.inputMeter = undefined;
    }
    private reset() {
        this.epoch++;
        this.cut();
        this.release();
        void this.audio?.close().catch(() => {});
        this.audio = undefined;
    }
    end() {
        if (this.stage) this.haptic();
        this.reset();
        this.stage = undefined;
        this.render();
    }
    mute() {
        if (!this.stage?.mic) return;
        this.reset();
        this.show('muted');
    }
    private fail(error: unknown) {
        this.reset();
        this.show(
            'error',
            error instanceof Error ? error.message : 'Voice unavailable. You can still type.'
        );
    }
    private meter() {
        const meter = this.audio!.createAnalyser();
        meter.fftSize = 1024;
        meter.smoothingTimeConstant = 0.5;
        return meter;
    }
    async begin(mode: Mode = 'dialogue', file?: File, continuous = true) {
        this.reset();
        if (document.hidden) return this.end();
        const id = this.epoch;
        this.stage = {
            mode,
            phase: 'opening',
            continuous: mode === 'dialogue' && continuous,
            mic: false,
            text: ''
        };
        this.render(this.stage);
        try {
            if (!window.AudioContext) throw Error('Audio unavailable in this browser.');
            const audio = (this.audio = new AudioContext());
            await audio.resume();
            if (id !== this.epoch) return;
            audio.onstatechange = () => {
                if (id === this.epoch && audio.state !== 'running') this.end();
            };
            if (file) {
                if (file.size > 10000000) throw Error('Choose a clip smaller than 10 MB.');
                const decoded = await audio.decodeAudioData(await file.arrayBuffer());
                if (id === this.epoch) this.play(decoded, file.name);
                return;
            }
            if (!navigator.mediaDevices?.getUserMedia || !audio.audioWorklet)
                throw Error('Microphone unavailable. Check permissions or use text.');
            await audio.audioWorklet.addModule('/capture.js');
            if (id !== this.epoch) return;
            if (!(await this.openMic(id)) || id !== this.epoch) return;
            this.listen();
            if (id !== this.epoch) return;
            // Probe alongside capture, never holding up an answer on an older host.
            this.streaming = false;
            if (mode === 'dialogue') {
                const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(3000)]);
                void this.api
                    .request<{ streaming: boolean }>('studio/status', 'GET', undefined, signal)
                    .then((status) => {
                        if (!signal.aborted) this.streaming = status?.streaming === true;
                    })
                    .catch(() => {});
            }
        } catch (error) {
            if (id === this.epoch) this.fail(error);
        }
    }
    private async openMic(id: number) {
        const audio = this.audio!;
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
            video: false
        });
        if (id !== this.epoch) {
            stream.getTracks().forEach((t) => t.stop());
            return false;
        }
        this.input = stream;
        this.focus(true);
        const track = stream.getAudioTracks()[0];
        if (!track || track.readyState === 'ended') throw Error('Microphone disconnected.');
        track.onended = track.onmute = () => {
            if (id === this.epoch) this.fail(Error('Microphone disconnected.'));
        };
        const source = audio.createMediaStreamSource(stream);
        this.inputMeter = this.meter();
        source.connect(this.inputMeter);
        if (this.stage!.mode === 'mic test') return true;
        this.node = new AudioWorkletNode(audio, 'capture', {
            channelCount: 1,
            channelCountMode: 'explicit'
        });
        this.node.onprocessorerror = () => {
            if (id === this.epoch) this.fail(Error('Microphone capture stopped.'));
        };
        source.connect(this.node);
        this.node.connect(audio.destination);
        return true;
    }
    private listen(barge = false) {
        const test = this.stage!.mode === 'mic test';
        if (document.hidden || (!test && !navigator.onLine)) return this.end();
        this.cut();
        this.haptic();
        if (!test) this.capture(undefined, barge);
        this.show('listening', '', this.inputMeter);
        if (!this.stage!.continuous) {
            this.timer = window.setTimeout(
                () => (test ? this.end() : void this.finish()),
                maxSeconds * 1000
            );
        }
    }
    private capture(meter?: AnalyserNode, barge = false) {
        const rate = this.audio!.sampleRate;
        const output = meter && new Float32Array(meter.fftSize);
        // Keep the initial consonant and the detector's onset when speech cuts off a reply.
        if (!barge) {
            this.frames = [];
            this.vad = new SpeechDetector();
        }
        let samples = this.frames.reduce((n, frame) => n + frame.length, 0);
        // Keep a short output tail in pre-roll but never let it trigger the next turn.
        let guard = this.stage!.phase === 'speaking' && !barge ? rate * 0.16 : 0;
        this.input!.getAudioTracks()[0].enabled = true;
        this.node!.port.onmessage = ({ data }: { data: Float32Array }) => {
            this.frames.push(data);
            samples += data.length;
            if (!this.vad.speaking && (meter || this.stage!.continuous)) {
                // Silence is not an utterance. Bound idle memory and start the 30s limit at speech.
                while (samples > rate * 0.32) samples -= this.frames.shift()!.length;
            }
            if (guard > 0) {
                guard -= data.length;
                return;
            }
            if (meter && output) meter.getFloatTimeDomainData(output);
            const endpoint = this.vad.push(data, rate, output);
            if (meter) {
                if (this.vad.speaking) this.listen(true);
            } else if ((endpoint && this.stage!.continuous) || samples >= maxSeconds * rate) {
                void this.finish();
            }
        };
    }
    interrupt() {
        if (this.stage?.mode !== 'dialogue') return;
        if (this.stage.phase === 'speaking' || this.stage.phase === 'preparing') this.listen();
    }
    async finish() {
        if (this.stage?.phase !== 'listening' || this.stage.mode === 'mic test') return;
        if (document.hidden || !navigator.onLine) return this.end();
        const id = this.epoch,
            rate = this.audio!.sampleRate;
        if (this.stage.continuous && !this.vad.speaking)
            return this.fail(Error('No speech detected. Try again or type instead.'));
        const samples = new Float32Array(this.frames.reduce((n, f) => n + f.length, 0));
        let i = 0;
        for (const f of this.frames) {
            samples.set(f, i);
            i += f.length;
        }
        const dictate = this.stage.mode === 'dictation';
        if (dictate) this.release();
        else this.pauseInput();
        this.haptic();
        this.show('transcribing');
        try {
            if (samples.length < rate * 0.2) throw Error('Too short. Speak for a little longer.');
            const { text } = await this.api.request<{ text: string }>(
                'voice/transcribe',
                'POST',
                wav(samples, rate),
                this.abort.signal
            );
            if (id !== this.epoch) return;
            if (document.hidden || !navigator.onLine) return this.end();
            if (!text.trim()) throw Error('No speech detected. Try again or type instead.');
            if (dictate) this.end();
            else this.show('checking', text);
            this.transcript(text, dictate);
        } catch (error) {
            if (id === this.epoch) this.fail(error);
        }
    }
    answer(text: string) {
        if (this.stage?.phase !== 'checking') return;
        const chunks = speechChunks(text);
        if (!chunks.length) return this.end();
        void this.speak(text, chunks, 0);
    }
    private speaking(text: string, meter: AnalyserNode) {
        if (this.stage!.continuous && this.prefs.barge) this.capture(meter);
        this.focus(true);
        this.show('speaking', text, meter);
    }
    private async speak(reply: string, chunks: string[], index: number) {
        const text = chunks[index];
        this.show('preparing', text);
        const id = this.epoch,
            signal = this.abort.signal;
        const ended = () => {
            if (id !== this.epoch || signal.aborted) return;
            if (index + 1 < chunks.length) {
                this.pauseInput();
                void this.speak(reply, chunks, index + 1);
            } else if (this.stage!.continuous) this.listen();
            else {
                this.reset();
                this.show('reply', reply);
            }
        };
        try {
            if (this.streaming) {
                const meter = this.meter();
                let started = false;
                try {
                    await playSpeechStream(this.api, text, signal, this.audio!, {
                        meter,
                        speed: speakingRate(this.prefs.speed),
                        ready: () => {
                            started = true;
                            this.speaking(text, meter);
                        }
                    });
                    return ended();
                } catch (error) {
                    // Piper may replace a failed start, never replay a partially spoken phrase.
                    if (
                        started ||
                        signal.aborted ||
                        (error instanceof ApiError && error.status === 401)
                    )
                        throw error;
                    this.streaming = false;
                }
            }
            const bytes = await this.api.request<ArrayBuffer>(
                'voice/speak',
                'POST',
                { text },
                signal
            );
            if (signal.aborted) return;
            const buffer = await this.audio!.decodeAudioData(bytes);
            if (!signal.aborted) this.play(buffer, text, ended);
        } catch (error) {
            if (id === this.epoch && !signal.aborted)
                this.fail(
                    Error(
                        `${error instanceof Error ? error.message : 'Speech unavailable'} · ${reply}`
                    )
                );
        }
    }
    private play(buffer: AudioBuffer, text: string, ended?: () => void) {
        const audio = this.audio!,
            clip = (this.clip = audio.createBufferSource()),
            meter = this.meter();
        const test = this.stage!.mode === 'local clip';
        clip.buffer = test ? buffer : stretchBuffer(audio, buffer, speakingRate(this.prefs.speed));
        clip.connect(meter);
        meter.connect(audio.destination);
        clip.onended = () => {
            clip.disconnect();
            meter.disconnect();
            this.clip = undefined;
            if (ended) ended();
            else this.end();
        };
        this.speaking(text, meter);
        clip.start(0, 0, test ? Math.min(45, buffer.duration) : buffer.duration);
    }
}

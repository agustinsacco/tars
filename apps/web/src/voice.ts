import { type Client, native } from './api';
import { playSpeechStream } from './stream';
import { maxSeconds, speechChunks, SpeechDetector, wav } from './wav';

export interface AudioPrefs {
    haptic: boolean;
    barge: boolean;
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
        this.stage = { mode: this.stage!.mode, phase, text, analyser };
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
            this.clip = undefined;
        }
    }
    private release() {
        clearTimeout(this.timer);
        if (this.node) {
            this.node.port.onmessage = null;
            this.node.disconnect();
            this.node = undefined;
        }
        this.input?.getTracks().forEach((t) => t.stop());
        this.input = undefined;
        this.focus(false);
        this.inputMeter = undefined;
        this.frames = [];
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
    async begin(mode: Mode = 'dialogue', file?: File) {
        this.reset();
        const id = this.epoch;
        this.stage = { mode, phase: 'opening', text: '' };
        this.render(this.stage);
        try {
            if (!window.AudioContext) throw Error('Audio unavailable in this browser.');
            const audio = (this.audio = new AudioContext());
            await audio.resume();
            if (id !== this.epoch) return;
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
        stream.getAudioTracks()[0].onended = () => {
            if (id === this.epoch) this.fail(Error('Microphone disconnected.'));
        };
        const source = audio.createMediaStreamSource(stream);
        this.inputMeter = this.meter();
        source.connect(this.inputMeter);
        this.node = new AudioWorkletNode(audio, 'capture', {
            channelCount: 1,
            channelCountMode: 'explicit'
        });
        source.connect(this.node);
        this.node.connect(audio.destination);
        return true;
    }
    private listen(frames: Float32Array[] = []) {
        this.cut();
        this.haptic();
        this.frames = frames;
        this.show('listening', '', this.inputMeter);
        const test = this.stage!.mode === 'mic test';
        const vad = new SpeechDetector();
        this.node!.port.onmessage = ({ data }: { data: Float32Array }) => {
            if (test) return;
            this.frames.push(data);
            const silence = vad.push(data, this.audio!.sampleRate);
            if (silence && this.stage?.mode === 'dialogue') void this.finish();
        };
        this.timer = window.setTimeout(
            () => (test ? this.end() : void this.finish()),
            maxSeconds * 1000
        );
    }
    interrupt() {
        if (this.input) this.listen();
        else void this.begin();
    }
    async finish() {
        if (this.stage?.phase !== 'listening' || this.stage.mode === 'mic test') return;
        const id = this.epoch,
            rate = this.audio!.sampleRate;
        const samples = new Float32Array(this.frames.reduce((n, f) => n + f.length, 0));
        let i = 0;
        for (const f of this.frames) {
            samples.set(f, i);
            i += f.length;
        }
        this.release();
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
            if (!text.trim()) throw Error('No speech detected. Try again or type instead.');
            const dictate = this.stage.mode === 'dictation';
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
    private async listenForBargeIn(id: number) {
        if (!this.prefs.barge || !(await this.openMic(id)) || id !== this.epoch) return;
        const audio = this.audio!,
            node = this.node!;
        const recent: Float32Array[] = [],
            vad = new SpeechDetector();
        node.port.onmessage = ({ data }: { data: Float32Array }) => {
            recent.push(data);
            if (recent.length > 15) recent.shift();
            vad.push(data, audio.sampleRate);
            if (vad.speaking) this.listen(recent);
        };
    }
    private async speak(reply: string, chunks: string[], index: number) {
        const text = chunks[index];
        this.show('preparing', text);
        const id = this.epoch,
            signal = this.abort.signal;
        const ended = () => {
            if (id !== this.epoch || signal.aborted) return;
            this.release();
            if (index + 1 < chunks.length) void this.speak(reply, chunks, index + 1);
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
                        speed: parseFloat(this.prefs.speed),
                        ready: async () => {
                            started = true;
                            await this.listenForBargeIn(id);
                            signal.throwIfAborted();
                            this.focus(true);
                            this.show('speaking', text, meter);
                        }
                    });
                    return ended();
                } catch (error) {
                    // Piper may replace a failed start, never replay a partially spoken phrase.
                    if (started || signal.aborted) throw error;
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
            if (signal.aborted) return;
            await this.listenForBargeIn(id);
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
        clip.buffer = buffer;
        clip.playbackRate.value = test ? 1 : parseFloat(this.prefs.speed);
        clip.connect(meter);
        meter.connect(audio.destination);
        clip.onended = () => {
            clip.disconnect();
            this.clip = undefined;
            if (ended) ended();
            else this.end();
        };
        this.focus(true);
        clip.start(0, 0, test ? Math.min(45, buffer.duration) : buffer.duration);
        this.show('speaking', text, meter);
    }
}

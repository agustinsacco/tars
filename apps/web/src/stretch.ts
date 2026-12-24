/**
 * Plays speech faster or slower without changing its pitch. Waveform-similarity overlap-add: takes
 * 20 ms steps through the input and joins each one where the waves line up best.
 */
export class Stretch {
    private input = new Float32Array(0);
    /** Samples already dropped from the front of `input`. */
    private base = 0;
    private read = 0;
    private written = 0;
    private last = 0;
    private steps = 0;
    private readonly hop: number;
    private readonly search: number;
    private readonly speed: number;
    constructor(speed: number, rate: number) {
        if (!Number.isFinite(speed) || speed < 0.5 || speed > 2)
            throw Error('Invalid playback speed');
        this.speed = speed;
        this.hop = Math.round(rate * 0.02);
        this.search = Math.round(rate * 0.01);
    }

    /** Resolves what can be played so far. Call with `end` once, for the rest. */
    push(data: Float32Array, end = false): Float32Array {
        if (this.speed === 1) return data;
        const { hop, search, speed } = this;
        this.read += data.length;
        const joined = new Float32Array(this.input.length + data.length);
        joined.set(this.input);
        joined.set(data, this.input.length);
        this.input = joined;
        const blocks: Float32Array[] = [];
        for (;;) {
            const target = Math.round(this.steps * hop * speed);
            if (end ? target >= this.read : target + search + 2 * hop > this.read) break;
            const start = this.steps ? this.align(target) : 0;
            const block = new Float32Array(hop);
            for (let i = 0; i < hop; i++) {
                const next = this.at(start + i);
                if (!this.steps) {
                    block[i] = next;
                    continue;
                }
                const fade = 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / hop);
                block[i] = this.at(this.last + hop + i) * (1 - fade) + next * fade;
            }
            blocks.push(block);
            this.last = start;
            this.steps++;
        }
        // Keep what the next join can still reach.
        const keep = Math.min(
            this.last + hop,
            Math.round(this.steps * hop * speed) - search,
            this.read
        );
        if (keep > this.base) {
            this.input = this.input.slice(keep - this.base);
            this.base = keep;
        }
        let output = new Float32Array(blocks.length * hop);
        blocks.forEach((block, i) => output.set(block, i * hop));
        if (end) {
            const rest = Math.max(0, Math.round(this.read / speed) - this.written);
            output = output.slice(0, rest);
        }
        this.written += output.length;
        return output;
    }

    private at(index: number) {
        return this.input[index - this.base] ?? 0;
    }

    /** The start near `target` that best continues what is playing now. */
    private align(target: number) {
        const { hop, search } = this;
        const from = this.last + hop;
        const score = (start: number) => {
            let match = 0,
                power = 1e-9;
            for (let i = 0; i < hop; i += 2) {
                const next = this.at(start + i);
                match += this.at(from + i) * next;
                power += next * next;
            }
            return match / Math.sqrt(power);
        };
        const low = Math.max(this.base, target - search);
        let best = target,
            top = score(target);
        const consider = (start: number) => {
            const value = score(start);
            if (value > top) {
                top = value;
                best = start;
            }
        };
        for (let start = low; start <= target + search; start += 6) consider(start);
        const coarse = best;
        for (let d = -5; d <= 5; d++) if (coarse + d >= low) consider(coarse + d);
        return best;
    }
}

/** The saved voice is a measured reader. This is how much faster TARS talks in a conversation. */
const CONVERSATION = 1.2;

/** Playback rate for a "Speaking speed" choice such as `1.0×`. */
export function speakingRate(speed: string) {
    return Math.min(2, Math.max(0.5, (parseFloat(speed) || 1) * CONVERSATION));
}

export function stretchBuffer(audio: AudioContext, buffer: AudioBuffer, speed: number) {
    if (speed === 1) return buffer;
    const samples = new Stretch(speed, buffer.sampleRate).push(buffer.getChannelData(0), true);
    const output = audio.createBuffer(1, Math.max(1, samples.length), buffer.sampleRate);
    output.getChannelData(0).set(samples);
    return output;
}

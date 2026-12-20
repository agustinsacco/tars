export const realtimeRate = 24_000;
const samples = 3200;
export const frameMs = (1000 * samples) / realtimeRate;

/** Carry partial samples and frames across worklet messages, including at 44.1 kHz. */
export class RealtimePcm {
    private readonly bytes = new Uint8Array(samples * 2);
    private readonly view = new DataView(this.bytes.buffer);
    private size = 0;
    private weight = 0;
    private sum = 0;

    push(input: Float32Array, rate: number, emit: (pcm: string) => void) {
        if (!Number.isFinite(rate) || rate < 8000) throw Error('Invalid input rate');
        for (const value of input) {
            let remaining = realtimeRate;
            while (remaining > 0) {
                const step = Math.min(rate - this.weight, remaining);
                this.sum += value * step;
                this.weight += step;
                remaining -= step;
                if (this.weight < rate) continue;
                const sample = Math.round((32768 * this.sum) / rate);
                this.view.setInt16(this.size, Math.max(-32768, Math.min(32767, sample)), true);
                this.size += 2;
                this.weight = this.sum = 0;
                if (this.size === this.bytes.length) {
                    this.size = 0;
                    emit(btoa(String.fromCharCode(...this.bytes)));
                }
            }
        }
    }
}

export function decodeRealtimePcm(pcm: string, samplesPerFrame = samples) {
    if (pcm === '') return;
    if (typeof pcm !== 'string' || pcm.length !== 4 * Math.ceil((samplesPerFrame * 2) / 3))
        throw Error('Invalid frame size');
    const raw = atob(pcm);
    if (raw.length !== samplesPerFrame * 2 || btoa(raw) !== pcm)
        throw Error('Invalid frame encoding');
    const output = new Float32Array(samplesPerFrame);
    for (let i = 0; i < samplesPerFrame; i++) {
        const value = raw.charCodeAt(i * 2) | (raw.charCodeAt(i * 2 + 1) << 8);
        output[i] = (value >= 32768 ? value - 65536 : value) / 32768;
    }
    return output;
}

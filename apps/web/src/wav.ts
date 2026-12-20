const rate = 16000;
export const maxSeconds = 30;

/** Mono PCM16, bounded to the host's 30-second utterance limit. */
export function wav(samples: Float32Array, sampleRate: number) {
    const step = sampleRate / rate;
    const length = Math.min(rate * maxSeconds, Math.floor(samples.length / step));
    const buffer = new ArrayBuffer(44 + length * 2);
    const view = new DataView(buffer);
    function ascii(offset: number, s: string) {
        for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
    }
    ascii(0, 'RIFF');
    view.setUint32(4, buffer.byteLength - 8, true);
    ascii(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    ascii(36, 'data');
    view.setUint32(40, length * 2, true);
    for (let i = 0; i < length; i++) {
        const start = Math.floor(i * step),
            end = Math.max(start + 1, Math.floor((i + 1) * step));
        let v = 0;
        for (let j = start; j < end; j++) v += samples[j];
        view.setInt16(
            44 + 2 * i,
            Math.max(-32768, Math.min(32767, Math.round((v * 32768) / (end - start)))),
            true
        );
    }
    return new Blob([buffer], { type: 'audio/wav' });
}

function rms(frame: Float32Array) {
    let power = 0;
    for (const n of frame) power += n * n;
    return Math.sqrt(power / frame.length);
}

/** Only post-AEC input can trigger speech. During playback, recent output raises the
 * threshold so delayed speaker leakage is less likely to interrupt its own reply. */
export class SpeechDetector {
    private activeMs = 0;
    private quietMs = 0;
    private floor = 0.002;
    private outputPeak = 0;
    speaking = false;
    push(frame: Float32Array, rate: number, output?: Float32Array) {
        const level = rms(frame),
            ms = (1000 * frame.length) / rate;
        let threshold = Math.max(this.speaking ? 0.009 : 0.014, this.floor * 3);
        if (output) {
            this.outputPeak = Math.max(rms(output), this.outputPeak * Math.exp(-ms / 400));
            threshold = Math.max(threshold, 0.04, this.outputPeak * 1.1);
        }
        if (level < threshold) {
            if (!output && !this.speaking) this.floor += 0.08 * (level - this.floor);
            this.quietMs += ms;
            if (this.quietMs > 60) this.activeMs = 0;
        } else {
            this.activeMs += ms;
            this.quietMs = 0;
        }
        if (this.activeMs >= (output ? 180 : 100)) this.speaking = true;
        return this.speaking && this.quietMs >= 480;
    }
}

/** Prefer complete phrases, then words. A long unbroken word may need a Unicode-safe cut. */
export function speechChunks(reply: string) {
    const chunks: string[] = [];
    let text = reply.trim();
    while (text.length > 240) {
        const prefix = text.slice(0, 240);
        const sentence = [...prefix.matchAll(/[.!?。！？](?=\s|$)/gu)].at(-1)?.index;
        const space = prefix.search(/\s+\S*$/u);
        const end =
            sentence !== undefined && sentence >= 120
                ? sentence + 1
                : space > 0
                  ? space
                  : /[\uD800-\uDBFF]$/.test(prefix)
                    ? 239
                    : 240;
        chunks.push(text.slice(0, end).trimEnd());
        text = text.slice(end).trimStart();
    }
    if (text) chunks.push(text);
    return chunks;
}

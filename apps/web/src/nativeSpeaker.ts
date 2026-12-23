import type { NativeDuplex } from './duplex';
import { realtimeRate } from './realtimePcm';

/** Feed the Android communication track, not WebView's separate media route.
 * Stay below the bridge's 4 x 133 ms queue. A flush fences the current write. */
export class NativeSpeaker {
    private until = 0;
    private phase = 0;
    constructor(
        private bridge: NativeDuplex & { drain?(): Promise<void> },
        private speed: number,
        private signal: AbortSignal,
        private meter: (level: number) => void
    ) {
        if (!Number.isFinite(speed) || speed < 0.5 || speed > 2)
            throw Error('Invalid playback speed');
        signal.addEventListener('abort', this.flush, { once: true });
    }

    private flush = () => this.bridge.flush();

    async push(buffer: AudioBuffer) {
        const input = buffer.getChannelData(0);
        const step = (buffer.sampleRate * this.speed) / realtimeRate;
        const bytes = new Uint8Array(3840); // 80 ms at 24 kHz
        const view = new DataView(bytes.buffer);
        while (this.phase < input.length) {
            const wait = this.until - performance.now() - 230;
            if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
            this.signal.throwIfAborted();
            let n = 0,
                power = 0;
            while (n < bytes.length && this.phase < input.length) {
                const i = Math.floor(this.phase),
                    a = input[i];
                const sample = a + ((input[i + 1] ?? a) - a) * (this.phase - i);
                power += sample * sample;
                view.setInt16(
                    n,
                    Math.max(-32768, Math.min(32767, Math.round(sample * 32768))),
                    true
                );
                n += 2;
                this.phase += step;
            }
            this.meter(Math.sqrt((2 * power) / n));
            this.bridge.play(btoa(String.fromCharCode(...bytes.subarray(0, n))));
            this.until = Math.max(performance.now(), this.until) + (1000 * n) / (2 * realtimeRate);
        }
        this.phase -= input.length;
    }

    async drain() {
        this.signal.throwIfAborted();
        if (this.bridge.drain) {
            await this.bridge.drain();
            this.signal.throwIfAborted();
            return true;
        }
        // Older APKs have no AudioTrack acknowledgement.
        const wait = this.until - performance.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        this.signal.throwIfAborted();
        return false;
    }

    close(failed: boolean) {
        this.signal.removeEventListener('abort', this.flush);
        if (failed && !this.signal.aborted) this.flush();
    }
}

// Both the native bridge and AudioWorklet deliver 20 ms of post-AEC mono audio.
// Keep a short prefix locally: waiting for proof of speech must not cut off its onset.
export class TurnGate {
    private prefix: Float32Array[] = [];
    private onset = 0;
    private ambient = 0.002;
    private residual = 0.003;
    private recent = 0;
    private caution = 0;
    private remaining = 0;
    private protectedSpeech = false;
    private quiet = 0;
    private loud = 0;
    private noise = 0;

    get overlap() {
        return this.protectedSpeech;
    }
    get guarded() {
        return this.remaining > 0;
    }
    get threshold() {
        return Math.min(0.025, Math.max(0.008, this.ambient * 3));
    }

    reset() {
        this.prefix = [];
        this.remaining = this.recent = this.onset = this.quiet = this.caution = 0;
        this.protectedSpeech = false;
    }
    // Do not clear protection just because speech is quiet mid-phrase.
    finish() {
        this.protectedSpeech = false;
        this.quiet = 0;
    }
    /** The sound that opened the gate had no words. Expect the same loudness for a few seconds. */
    ignore() {
        this.noise = Math.min(0.05, Math.max(this.noise, this.loud));
        this.finish();
    }
    tail(outputMs: number) {
        if (!this.protectedSpeech) this.remaining = 120 + Math.min(400, Math.max(0, outputMs));
    }
    step(
        data: Float32Array,
        ms: number,
        level: number,
        playing: boolean,
        output: number,
        delay: number,
        enabled: boolean
    ) {
        this.noise *= Math.exp(-ms / 4000);
        if (this.protectedSpeech) {
            this.loud += (level - this.loud) * (1 - Math.exp(-ms / 200));
            this.quiet = level < this.threshold ? this.quiet + ms : 0;
            return { pass: true, quiet: this.quiet >= 2000 };
        }
        if (!playing && !this.guarded) {
            if (level < 0.012) this.ambient += (level - this.ambient) * (1 - Math.exp(-ms / 240));
            return { pass: true };
        }
        this.remaining = Math.max(0, this.remaining - ms);
        // Estimate leakage *after* echo cancellation, not the volume sent to the speaker.
        const threshold = Math.max(
            this.threshold,
            0.014,
            this.residual * 2.5,
            this.noise * 1.5,
            Math.min(0.055, output * 0.18)
        );
        if (level >= threshold) this.onset += ms;
        else {
            this.onset = 0;
            if (playing)
                this.residual +=
                    (Math.min(level, 0.018) - this.residual) * (1 - Math.exp(-ms / 320));
        }
        this.recent = level >= this.threshold ? 160 : Math.max(0, this.recent - ms);
        // Keep the longer conservative interval for tool authority only.
        // It no longer holds the microphone shut while the speaker continues.
        this.caution =
            level >= Math.min(0.016, Math.max(0.004, this.ambient * 1.6))
                ? 820
                : Math.max(0, this.caution - ms);
        if (enabled) {
            this.prefix.push(data);
            if (this.prefix.length > 14) this.prefix.shift();
        }
        const end = !playing && !this.guarded;
        if (enabled && (this.onset >= delay || (end && this.recent > 0))) {
            const prefix = this.prefix;
            const detectionMs = this.onset;
            this.reset();
            this.protectedSpeech = true;
            this.loud = level;
            return { pass: true, prefix, detectionMs };
        }
        if (end) {
            // With interruption disabled, never grant a lookup from a clipped tail.
            const clipped = this.caution > 0;
            this.reset();
            this.protectedSpeech = clipped;
        }
        return { pass: false };
    }
}

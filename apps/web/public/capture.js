// Worklet output remains silent. Move ~20 ms of mono input at a time.
class Capture extends AudioWorkletProcessor {
    frame = new Float32Array(Math.round(sampleRate / 50));
    used = 0;
    process(inputs) {
        const mono = inputs[0]?.[0];
        if (!mono) return true;
        for (const value of mono) {
            this.frame[this.used++] = value;
            if (this.used === this.frame.length) {
                this.port.postMessage(this.frame);
                this.used = 0;
            }
        }
        return true;
    }
}
registerProcessor('capture', Capture);

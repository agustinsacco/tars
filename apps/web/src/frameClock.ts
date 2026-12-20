const frameMs = 1000 / 7.5;
/** Bound outstanding audio, not response latency. A phone may have several 133 ms frames
 * in transit even when the host is keeping up. Never retransmit stale input after a stall. */
export class FrameClock {
    private sent = 0;
    private pending: number[] = [];
    private previous?: number;
    jitter = 0;
    dropped = 0;
    get depth() {
        return this.pending.length;
    }
    get next() {
        return this.sent;
    }
    get oldest() {
        return this.pending[0];
    }
    push(now: number) {
        if (this.depth >= 6) {
            this.dropped++;
            return;
        }
        this.pending.push(now);
        return this.sent++;
    }
    receive(seq: number, now: number) {
        if (!this.depth || seq !== this.sent - this.depth) throw Error('Invalid audio sequence');
        const elapsed = now - this.pending.shift()!;
        if (this.previous !== undefined)
            this.jitter += (Math.abs(this.previous - elapsed) - this.jitter) / 8;
        this.previous = elapsed;
        return elapsed;
    }
    get lead() {
        return Math.min(frameMs, 25 + this.jitter * 2);
    }
}

/** Bound outstanding audio, not response latency. A phone may have several 133 ms frames
 * in transit even when the host is keeping up. Never retransmit stale input after a stall. */
export class FrameClock {
    private sent = 0;
    private pending: number[] = [];
    private previous?: number;
    jitter = 0;
    get depth() {
        return this.pending.length;
    }
    get nextSequence() {
        return this.sent;
    }
    get oldest() {
        return this.pending[0];
    }
    push(now: number) {
        if (this.depth >= 6) return;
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
}

// Keep the six-frame wire contract. A short scheduling or network stall can
// borrow up to six more frames locally. No retries, holes or cross-session replay.
export class AudioWindow {
    readonly clock = new FrameClock();
    private readonly waiting: { pcm: string; muted: boolean; at: number }[] = [];
    private peak = 0;
    get depth() {
        return this.clock.depth + this.waiting.length;
    }
    get nextSequence() {
        return this.clock.nextSequence + this.waiting.length;
    }
    get queued() {
        return this.waiting.length;
    }
    clear() {
        this.waiting.length = this.peak = 0;
    }
    expired(now: number) {
        return (
            now - (this.clock.oldest ?? now) >= 1600 || now - (this.waiting[0]?.at ?? now) >= 800
        );
    }
    push(pcm: string, muted: boolean, now: number, send: SendFrame) {
        if (this.expired(now) || this.waiting.length >= 6) return false;
        const seq = this.clock.push(now);
        if (seq !== undefined) send(seq, pcm, muted);
        else {
            this.waiting.push({ pcm, muted, at: now });
            this.peak = Math.max(this.peak, this.queued);
        }
        return true;
    }
    receive(seq: number, now: number, send: SendFrame) {
        if (this.expired(now)) return;
        const elapsed = this.clock.receive(seq, now);
        const next = this.waiting.shift();
        let recovered;
        if (next) {
            const nextSeq = this.clock.push(now);
            if (nextSeq === undefined) throw Error('Audio window invariant');
            send(nextSeq, next.pcm, next.muted);
            if (!this.waiting.length) {
                recovered = this.peak;
                this.peak = 0;
            }
        }
        return { elapsed, recovered };
    }
}
type SendFrame = (seq: number, pcm: string, muted: boolean) => void;

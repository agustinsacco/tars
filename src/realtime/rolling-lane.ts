import { randomUUID } from 'node:crypto';
import { EngineFailure, EngineLane, type EngineStart, type EngineReply } from './engine.js';

// Radiance cannot resume a conversation. Prefer a quiet boundary while there is
// room left for an answer, then reset before either the wall or frame limit.
const minute = 60_000;
const framesPerMinute = 450;
const limit = 24;
const pause = 22;
function quiet(pcm?: Buffer) {
    if (!pcm) return true;
    for (let offset = 0; offset < pcm.length; offset += 2)
        if (Math.abs(pcm.readInt16LE(offset)) > 500) return false;
    return true;
}

/** One authorized microphone session. Only the original style and consented reference
 * cross a model reset. Never replay microphone data, captions, tasks or Core output. */
export class RollingLane {
    private current: EngineLane;
    private base = 0;
    private since = 0;
    private silence = 0;
    private startOptions?: EngineStart;
    private lifetime?: AbortSignal;
    private closed = false;
    onEnd?: EngineLane['onEnd'];
    constructor(private readonly home: string) {
        this.current = this.create();
    }
    private create() {
        const lane = new EngineLane(this.home);
        lane.onEnd = (kind) => {
            if (this.current === lane && !this.closed) this.onEnd?.(kind);
        };
        return lane;
    }
    async start(options: EngineStart, signal: AbortSignal) {
        this.startOptions = options;
        this.lifetime = signal;
        this.since = performance.now();
        await this.current.start(options, signal);
    }
    async step(
        seq: number,
        pcm: Buffer,
        deadline: number
    ): Promise<EngineReply & { renewed?: boolean }> {
        const signal = this.lifetime;
        if (!signal || signal.aborted || !this.startOptions || this.closed)
            throw new EngineFailure('closed');
        const age = Math.max(
            (seq - this.base) / framesPerMinute,
            (performance.now() - this.since) / minute
        );
        const renew = age >= limit || (age >= pause && this.silence >= 5 && quiet(pcm));
        if (renew) {
            this.current.close();
            this.base = seq;
            this.since = performance.now();
            this.silence = 0;
            const timer = AbortSignal.timeout(1500);
            this.current = this.create();
            try {
                await this.current.start(
                    { ...this.startOptions, sessionId: randomUUID() },
                    AbortSignal.any([signal, timer])
                );
            } catch {
                this.current.close();
                throw new EngineFailure(timer.aborted ? 'timeout' : 'failure');
            }
        }
        if (signal.aborted || this.closed) throw new EngineFailure('closed');
        const reply = await this.current.step(seq - this.base, pcm, deadline);
        this.silence = quiet(pcm) && quiet(reply.pcm) ? this.silence + 1 : 0;
        return renew
            ? { ...reply, renewed: true, ms: Math.round(performance.now() - this.since) }
            : reply;
    }
    close() {
        this.closed = true;
        this.startOptions = undefined;
        this.current.close();
    }
}

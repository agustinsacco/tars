import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { GatewayStream, GatewayStreamLane } from '../gateway/gateway-stream.js';
import { GatewayError, type GatewayRequestContext } from '../gateway/gateway-types.js';
import {
    EngineFailure,
    EngineLane,
    PCM_FRAME_BYTES,
    type EngineReply,
    probeEngine
} from './engine.js';
import { intelligence } from './intelligence.js';
import { liveSetup } from './management.js';
import { liveSettings } from '../companion/preferences.js';

/** Content-free correlation only: the random session id, timings and frame numbers. */
export type RealtimeTrace = (
    event: 'start' | 'frame' | 'stop' | 'failure' | 'timeout',
    id: string,
    ms?: number,
    seq?: number
) => void;
type Ending = 'stop' | 'failure' | 'timeout';

const READY_MS = 15_000;
const IDLE_MS = 10_000;
/** The authenticated connection spans bounded model contexts, never a foreground change. */
const LIFETIME_MS = 65 * 60_000;
/** A stream ticket must be redeemed on the socket within this. */
const TICKET_MS = 10_000;
const TICKET_BYTES = 32;
/** 7.5 frames per second for the lifetime; faster clients cannot outrun the engine's context. */
const MAX_FRAMES = (LIFETIME_MS / 1_000) * 7.5;
const PCM_BASE64_CHARS = Math.ceil(PCM_FRAME_BYTES / 3) * 4;

const startInput = z.strictObject({ consent: z.literal(true), stream: z.literal(2) });
const streamFrame = z.strictObject({
    seq: z.number().int().min(0),
    pcm: z.string().length(PCM_BASE64_CHARS),
    muted: z.boolean()
});
const stopInput = z.strictObject({ id: z.uuid() });
const ticketInput = z.strictObject({ id: z.uuid() });
/** First socket message: the session and its ticket, 32 random bytes as unpadded base64url. */
const streamHello = z.strictObject({
    id: z.uuid(),
    ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
});
const ticketHash = (ticket: string) => createHash('sha256').update(ticket).digest();

/** Canonical base64 of exactly one PCM16 frame, or undefined. */
function framePcm(pcm: string): Buffer | undefined {
    const bytes = Buffer.from(pcm, 'base64');
    return bytes.length === PCM_FRAME_BYTES && bytes.toString('base64') === pcm ? bytes : undefined;
}

const unavailable = () => new GatewayError(503, 'Realtime unavailable');
const ended = () => new GatewayError(409, 'Realtime session ended');
const notFound = () => new GatewayError(404, 'Realtime session not found');

/** The single realtime lane across the process: the local engine serves one conversation. */
let lane: RealtimeSession | undefined;

class RealtimeSession {
    readonly id = randomUUID();
    private readonly began = performance.now();
    private readonly abort = new AbortController();
    private readonly timers: NodeJS.Timeout[] = [];
    private idle?: NodeJS.Timeout;
    private engine?: EngineLane;
    private nextSeq = 0;
    private pending = false;
    /** Hash of the one unredeemed stream ticket; the ticket itself is never kept. */
    private ticket?: { hash: Buffer; expiry: NodeJS.Timeout };
    private streamed = false;
    private violated = false;
    running = false;
    ending?: Ending;

    constructor(
        readonly owner: RealtimeSessions,
        readonly deviceId: string,
        private readonly trace: RealtimeTrace
    ) {
        this.timers.push(setTimeout(() => this.end('timeout'), READY_MS).unref());
    }

    get signal(): AbortSignal {
        return this.abort.signal;
    }

    private emit(event: Parameters<RealtimeTrace>[0], ms?: number, seq?: number) {
        try {
            this.trace(event, this.id, ms, seq);
        } catch {
            // Diagnostics never affect the session.
        }
    }

    attach(engine: EngineLane) {
        this.engine = engine;
        engine.onEnd = (kind) => this.end(kind);
        if (this.ending) engine.close();
    }

    ready() {
        for (const timer of this.timers.splice(0)) clearTimeout(timer);
        this.timers.push(setTimeout(() => this.end('timeout'), LIFETIME_MS).unref());
        this.running = true;
        this.armIdle();
        this.emit('start', Math.round(performance.now() - this.began));
    }

    private armIdle() {
        clearTimeout(this.idle);
        this.idle = setTimeout(() => this.end('timeout'), IDLE_MS).unref();
    }

    end(ending: Ending) {
        if (this.ending) return;
        this.ending = ending;
        this.running = false;
        for (const timer of this.timers.splice(0)) clearTimeout(timer);
        clearTimeout(this.idle);
        this.dropTicket();
        this.abort.abort();
        this.engine?.close();
        if (lane === this) lane = undefined;
        this.emit(ending, Math.round(performance.now() - this.began));
    }

    /** The client broke the frame protocol. Traced as a failure; a stream closes as a violation. */
    private violation() {
        this.violated = true;
        this.end('failure');
    }

    private dropTicket() {
        clearTimeout(this.ticket?.expiry);
        this.ticket = undefined;
    }

    /** Issues the session's stream ticket, replacing an unredeemed one. One socket per session. */
    issueTicket(): string {
        if (!this.running) throw ended();
        if (this.streamed) throw new GatewayError(409, 'Realtime stream already open');
        this.dropTicket();
        const ticket = randomBytes(TICKET_BYTES).toString('base64url');
        this.ticket = {
            hash: ticketHash(ticket),
            expiry: setTimeout(() => this.dropTicket(), TICKET_MS).unref()
        };
        return ticket;
    }

    /**
     * Redeems the ticket once and binds a socket to this session. The lane ends with the session
     * and the session ends with the socket; neither is resumed.
     */
    openStream(ticket: string): GatewayStreamLane | undefined {
        const issued = this.ticket;
        if (!this.running || !issued || !timingSafeEqual(ticketHash(ticket), issued.hash))
            return undefined;
        this.dropTicket();
        this.streamed = true;
        const lane = new AbortController();
        this.signal.addEventListener(
            'abort',
            () => lane.abort(this.violated ? 'protocol' : this.ending),
            { once: true }
        );
        return {
            deviceId: this.deviceId,
            signal: lane.signal,
            stop: () => this.end('stop'),
            frame: async (message, signal) => {
                const input = streamFrame.safeParse(message);
                if (!input.success) {
                    this.violation();
                    throw new GatewayError(400, 'Invalid realtime frame');
                }
                return this.frame(input.data.seq, input.data.pcm, input.data.muted, signal);
            }
        };
    }

    async frame(seq: number, pcm: string, muted: boolean, signal: AbortSignal) {
        if (this.pending || seq !== this.nextSeq) {
            this.violation();
            throw ended();
        }
        if (seq >= MAX_FRAMES) {
            this.end('timeout');
            throw ended();
        }
        const bytes = framePcm(pcm);
        if (!bytes) {
            this.violation();
            throw new GatewayError(400, 'Invalid realtime frame');
        }
        // A dropped request leaves the client unsure whether the engine consumed the frame.
        const fence = () => this.end('stop');
        if (signal.aborted) fence();
        if (!this.running) throw ended();
        signal.addEventListener('abort', fence, { once: true });
        this.pending = true;
        clearTimeout(this.idle);
        let reply: EngineReply;
        try {
            reply = await this.engine!.step(pcm, muted, this.signal);
        } catch (error) {
            const kind = error instanceof EngineFailure ? error.kind : 'failure';
            if (kind !== 'closed') this.end(kind);
            throw this.ending === 'stop' ? ended() : unavailable();
        } finally {
            this.pending = false;
            signal.removeEventListener('abort', fence);
        }
        if (!this.running) throw ended();
        this.nextSeq = seq + 1;
        this.armIdle();
        this.emit('frame', reply.ms, seq);
        if (muted || reply.skipped)
            return { seq, pcm: '', ms: reply.ms, speaking: false, skipped: reply.skipped };
        return { seq, pcm: '', ...reply };
    }
}

/** A device owns one ephemeral recognition stream. Only finalized microphone
 * transcripts may be submitted separately as live, read-only conversation turns. */
export class RealtimeSessions implements GatewayStream {
    private readonly home: string;

    constructor(
        home: string,
        private readonly traceFor: (deviceId: string) => RealtimeTrace,
        /** A device opened the app or started voice. The first question should not wait. */
        private readonly onOpen: () => void = () => undefined
    ) {
        this.home = resolve(home);
    }

    async handle(
        method: string,
        path: string,
        body: unknown,
        context: GatewayRequestContext
    ): Promise<unknown> {
        const routes: Record<string, string> = {
            '/v2/realtime/status': 'GET',
            '/v2/realtime/start': 'POST',
            '/v2/realtime/setup': method,
            '/v2/realtime/ticket': 'POST',
            '/v2/realtime/stop': 'POST'
        };
        if (!Object.hasOwn(routes, path)) return undefined;
        if (!context.deviceId) throw new GatewayError(401, 'Unauthorized');
        if (method !== routes[path]) throw new GatewayError(405, 'Method not allowed');
        if (path === '/v2/realtime/status') return this.status(context);
        if (path === '/v2/realtime/start') return this.start(body, context);
        if (path === '/v2/realtime/setup')
            return liveSetup(this.home, method, body, context.signal, !!lane);
        if (path === '/v2/realtime/ticket') return this.ticket(body, context.deviceId);
        const input = stopInput.safeParse(body);
        if (!input.success) throw new GatewayError(400, 'Expected a realtime session id');
        this.owned(input.data.id, context.deviceId)?.end('stop');
        return { stopped: true };
    }

    /** Fences this controller's session for one device (revocation) or all (shutdown). */
    stop(deviceId?: string): void {
        if (lane?.owner === this && (deviceId === undefined || lane.deviceId === deviceId))
            lane.end('stop');
    }

    /** The socket presents no device credential: the ticket alone selects and proves the session. */
    openStream(hello: unknown): GatewayStreamLane | undefined {
        const input = streamHello.safeParse(hello);
        if (!input.success || lane?.owner !== this || lane.id !== input.data.id) return undefined;
        return lane.openStream(input.data.ticket);
    }

    private ticket(body: unknown, deviceId: string) {
        const input = ticketInput.safeParse(body);
        if (!input.success) throw new GatewayError(400, 'Expected a realtime session id');
        const session = this.owned(input.data.id, deviceId);
        if (!session?.running) throw notFound();
        return { ticket: session.issueTicket() };
    }

    private owned(id: string, deviceId: string) {
        return lane?.owner === this && lane.id === id && lane.deviceId === deviceId
            ? lane
            : undefined;
    }

    private async status({ deviceId, signal }: GatewayRequestContext) {
        this.onOpen();
        const { ready } = await probeEngine(this.home, signal);
        const busy = lane !== undefined && !(lane.owner === this && lane.deviceId === deviceId);
        return {
            stream: 2,
            available: ready && !busy,
            reason: !ready ? 'offline' : busy ? 'busy' : undefined,
            ...liveSettings(this.home)
        };
    }

    private async start(body: unknown, { deviceId, signal }: GatewayRequestContext) {
        if (!startInput.safeParse(body).success)
            throw new GatewayError(400, 'Expected realtime consent');
        if (lane) {
            // A device restarting its own session replaces it; another device's lane is never taken.
            if (lane.owner !== this || lane.deviceId !== deviceId)
                throw new GatewayError(409, 'Realtime busy');
            lane.end('stop');
        }
        this.onOpen();
        const session = new RealtimeSession(this, deviceId, this.traceFor(deviceId));
        lane = session;
        const fence = () => session.end('stop');
        signal.addEventListener('abort', fence, { once: true });
        try {
            if (signal.aborted) throw new EngineFailure('closed');
            const engineLane = new EngineLane(this.home);
            session.attach(engineLane);
            const adaptive = intelligence(this.home).endpoint === 'adaptive';
            await engineLane.start(
                { ...liveSettings(this.home), ...(adaptive && { adaptive }) },
                session.signal
            );
            if (session.ending) throw new EngineFailure('closed');
            session.ready();
            return { id: session.id };
        } catch {
            session.end('failure');
            throw unavailable();
        } finally {
            signal.removeEventListener('abort', fence);
        }
    }
}

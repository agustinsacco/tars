import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { GatewayStream, GatewayStreamLane } from '../gateway/gateway-stream.js';
import { GatewayError, type GatewayRequestContext } from '../gateway/gateway-types.js';
import {
    EngineFailure,
    PCM_FRAME_BYTES,
    type EngineReply,
    type EngineUnavailable,
    probeEngine
} from './engine.js';
import { RollingLane } from './rolling-lane.js';
import { realtimeProfile } from './profile.js';

/** Content-free correlation only: the random session id, timings and frame numbers. */
export type RealtimeTrace = (
    event: 'start' | 'frame' | 'stop' | 'failure' | 'timeout',
    id: string,
    ms?: number,
    seq?: number
) => void;
type Ending = 'stop' | 'failure' | 'timeout';

/** Start, profile load, engine connect, prompt and reference must all finish within this. */
const READY_MS = 15_000;
/** A client that stops sending frames loses the lane. */
const IDLE_MS = 10_000;
/** The engine step target is under 100 ms; a reply this late ends the session. */
const STEP_MS = 1_000;
/** The authenticated connection spans bounded model contexts, never a foreground change. */
const LIFETIME_MS = 65 * 60_000;
/** A stream ticket must be redeemed on the socket within this. */
const TICKET_MS = 10_000;
const TICKET_BYTES = 32;
const ENGINE_MAX_MINUTES = 30;
/** 7.5 frames per second for the lifetime; faster clients cannot outrun the engine's context. */
const MAX_FRAMES = (LIFETIME_MS / 1_000) * 7.5;
const MAX_STYLE_CHARS = 300;
const MAX_TRANSCRIPT_CHARS = 1_000;
const MAX_CAPTION_CHARS = 200;
const MAX_REFERENCE_BYTES = 12 << 20;
const PCM_BASE64_CHARS = Math.ceil(PCM_FRAME_BYTES / 3) * 4;

/**
 * Fixed role. Haru is a base model with no tools or verified knowledge, so the card only asks it to
 * keep small talk and defer anything factual; nothing it says is trusted downstream.
 */
const ROLE =
    'You are Tars, chatting live by voice with your owner. Keep replies short, warm and natural. ' +
    'You cannot look anything up, remember anything, or take any action. Never state facts ' +
    'about the owner, their schedule, messages or tasks, and never claim something is done. ' +
    'If asked for facts or tasks, say Tars will check.';

const startInput = z.strictObject({ consent: z.literal(true) });
const frameInput = z.strictObject({
    id: z.uuid(),
    seq: z.number().int().min(0),
    pcm: z.string().length(PCM_BASE64_CHARS)
});
const stopInput = z.strictObject({ id: z.uuid() });
const ticketInput = z.strictObject({ id: z.uuid() });
/** First socket message: the session and its ticket, 32 random bytes as unpadded base64url. */
const streamHello = z.strictObject({
    id: z.uuid(),
    ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
});
/** A socket frame is the HTTP frame without the session id, which the ticket already fixed. */
const streamFrame = frameInput.omit({ id: true });

const ticketHash = (ticket: string) => createHash('sha256').update(ticket).digest();

/** Bounded single-line text with control, format, private-use and unassigned characters removed. */
function plainText(value: unknown, limit: number): string {
    if (typeof value !== 'string') return '';
    const text = value
        .slice(0, limit * 4)
        .normalize('NFKC')
        .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}<>|{}]+/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim();
    return [...text].slice(0, limit).join('').trim();
}

/** Untrusted model speech for display only; whitespace is kept because it is a stream delta. */
function caption(delta: string): string | undefined {
    const text = [...delta.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/gu, ' ')]
        .slice(0, MAX_CAPTION_CHARS)
        .join('');
    return text || undefined;
}

export function realtimeCard(style: string): string {
    const clean = plainText(style, MAX_STYLE_CHARS);
    return clean ? `${ROLE}\nSpeaking style: ${clean}` : ROLE;
}

function validReference(reference: unknown, limit = MAX_REFERENCE_BYTES): Buffer | undefined {
    if (!Buffer.isBuffer(reference)) return undefined;
    if (reference.length < 44 || reference.length > Math.min(limit, MAX_REFERENCE_BYTES))
        return undefined;
    if (reference.toString('latin1', 0, 4) !== 'RIFF') return undefined;
    if (reference.toString('latin1', 8, 12) !== 'WAVE') return undefined;
    return reference;
}

/** Canonical base64 of exactly one PCM16 frame, or undefined. */
function framePcm(pcm: string): Buffer | undefined {
    const bytes = Buffer.from(pcm, 'base64');
    return bytes.length === PCM_FRAME_BYTES && bytes.toString('base64') === pcm ? bytes : undefined;
}

function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new EngineFailure('closed'));
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(new EngineFailure('closed'));
        signal.addEventListener('abort', abort, { once: true });
        work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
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
    private engine?: RollingLane;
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

    attach(engine: RollingLane) {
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
                return this.frame(input.data.seq, input.data.pcm, signal);
            }
        };
    }

    async frame(seq: number, pcm: string, signal: AbortSignal) {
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
        let reply: EngineReply & { renewed?: boolean };
        try {
            reply = await this.engine!.step(seq, bytes, STEP_MS);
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
        const text = caption(reply.text);
        return {
            seq,
            pcm: reply.pcm ? reply.pcm.toString('base64') : '',
            ...(text ? { caption: text } : {}),
            ...(reply.renewed ? { renewed: true } : {}),
            ms: reply.ms
        };
    }
}

/**
 * Host-side controller for opt-in realtime talk: `/v2/realtime/{status,start,frame,ticket,stop}`
 * and the frames of `/v2/realtime/socket`.
 *
 * One device holds the one engine lane at a time. Sessions are bound to the starting device, end
 * on any protocol violation, missed deadline, idle gap, lifetime limit, dropped request or socket,
 * device revocation or shutdown, and are never resumed. Frames arrive either as lockstep HTTP
 * requests or, after the device redeems a single-use ticket, on one socket; the engine still sees
 * one frame at a time. Haru output is untrusted: frames return its audio and a sanitized caption
 * delta only, and nothing here acts on or stores them.
 */
export class RealtimeSessions implements GatewayStream {
    private readonly home: string;

    constructor(
        home: string,
        private readonly traceFor: (deviceId: string) => RealtimeTrace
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
            '/v2/realtime/frame': 'POST',
            '/v2/realtime/ticket': 'POST',
            '/v2/realtime/stop': 'POST'
        };
        if (!Object.hasOwn(routes, path)) return undefined;
        if (!context.deviceId) throw new GatewayError(401, 'Unauthorized');
        if (method !== routes[path]) throw new GatewayError(405, 'Method not allowed');
        if (path === '/v2/realtime/status') return this.status(context);
        if (path === '/v2/realtime/start') return this.start(body, context);
        if (path === '/v2/realtime/frame') return this.frame(body, context);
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

    private async loadProfile(signal: AbortSignal) {
        try {
            const profile = await until(realtimeProfile(this.home), signal);
            return {
                style: plainText(profile.style, MAX_STYLE_CHARS),
                reference: profile.reference,
                transcript: plainText(profile.transcript, MAX_TRANSCRIPT_CHARS)
            };
        } catch {
            signal.throwIfAborted();
            return undefined;
        }
    }

    private async status({ deviceId, signal }: GatewayRequestContext) {
        const [engine, profile] = await Promise.all([
            probeEngine(this.home, signal).catch(() => {
                throw unavailable();
            }),
            this.loadProfile(signal).catch(() => {
                throw unavailable();
            })
        ]);
        const busy = lane !== undefined && !(lane.owner === this && lane.deviceId === deviceId);
        const reason: EngineUnavailable | 'profile' | 'busy' | undefined = !engine.ready
            ? engine.reason
            : !profile
              ? 'profile'
              : busy
                ? 'busy'
                : undefined;
        return {
            available: !reason,
            ...(reason ? { reason } : {}),
            // Socket streaming, version 1: `/v2/realtime/ticket` then `/v2/realtime/socket`.
            stream: 1,
            profile: {
                style: profile?.style ?? '',
                reference: validReference(profile?.reference) !== undefined
            }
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
        const session = new RealtimeSession(this, deviceId, this.traceFor(deviceId));
        lane = session;
        const fence = () => session.end('stop');
        signal.addEventListener('abort', fence, { once: true });
        try {
            if (signal.aborted) throw new EngineFailure('closed');
            const engine = await probeEngine(this.home, session.signal);
            if (!engine.ready) throw new EngineFailure('failure');
            const profile = await this.loadProfile(session.signal);
            if (!profile) throw new EngineFailure('failure');
            const reference = validReference(profile.reference, engine.maxReferenceBytes);
            const engineLane = new RollingLane(this.home);
            session.attach(engineLane);
            await engineLane.start(
                {
                    sessionId: session.id,
                    card: realtimeCard(profile.style),
                    maxMinutes: ENGINE_MAX_MINUTES,
                    reference,
                    transcript: reference ? profile.transcript : ''
                },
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

    private async frame(body: unknown, { deviceId, signal }: GatewayRequestContext) {
        const input = frameInput.safeParse(body);
        if (!input.success) {
            // A malformed frame from the owning device still breaks the lockstep, so it ends the lane.
            const id = (body as { id?: unknown } | null)?.id;
            if (typeof id === 'string') this.owned(id, deviceId)?.end('failure');
            throw new GatewayError(400, 'Invalid realtime frame');
        }
        const session = this.owned(input.data.id, deviceId);
        if (!session?.running) throw notFound();
        return session.frame(input.data.seq, input.data.pcm, signal);
    }
}

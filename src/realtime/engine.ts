/**
 * Client for the local duplex engine, contract v0 (docs/DUPLEX-ENGINE.md in
 * jsaigou/radiance-strix@3eafc2440bb0794ab62c48ebe47116bd95ea5c49).
 *
 * The endpoint is fixed to loopback and never derived from configuration or requests. No engine
 * key is read or sent: an engine that requires one is reported as incompatible. Nothing here
 * logs; callers get typed failures without engine messages, card text or audio.
 */

const ENGINE_INFO_URL = 'http://127.0.0.1:17851/duplex/v1/info';
const ENGINE_SESSION_URL = 'ws://127.0.0.1:17851/duplex/v1/session';
/** The Haru architecture plugin registers its duplex tenant under this name (arch/haru/haru.cpp). */
const HARU_TENANT = 'haru';

export const SAMPLE_RATE = 24_000;
export const FRAME_SAMPLES = 3_200;
/** One mono 24 kHz PCM16 LE frame as exchanged with gateway clients. */
export const PCM_FRAME_BYTES = FRAME_SAMPLES * 2;
const F32_FRAME_BYTES = FRAME_SAMPLES * 4;
const STEP_BYTES = 4 + F32_FRAME_BYTES;
const STEP_HEADER_BYTES = 9;
/** The contract caps each reference message at 1 MiB. */
const REFERENCE_CHUNK_BYTES = 1 << 20;
const MAX_INFO_BYTES = 64 << 10;
const MAX_CONTROL_BYTES = 64 << 10;
/** A per-frame text delta is a few tokens; anything larger is a protocol violation. */
const MAX_STEP_TEXT_BYTES = 4_096;
const PROBE_MS = 2_000;

export type EngineUnavailable = 'offline' | 'loading' | 'incompatible';
export type EngineProbe =
    { ready: true; maxReferenceBytes?: number } | { ready: false; reason: EngineUnavailable };

/** `closed` is a local close; `timeout` covers our deadlines and the engine's `timeout` error. */
export type EngineFailureKind = 'failure' | 'timeout' | 'closed';

export class EngineFailure extends Error {
    constructor(readonly kind: EngineFailureKind) {
        super('Realtime engine unavailable');
        this.name = 'EngineFailure';
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readBounded(response: Response, limit: number): Promise<string | undefined> {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
            await reader.cancel().catch(() => {});
            return undefined;
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
}

/** Reads `/duplex/v1/info` and accepts only a ready contract "0" engine with a Haru text tenant. */
export async function probeEngine(signal: AbortSignal): Promise<EngineProbe> {
    let response: Response;
    try {
        response = await fetch(ENGINE_INFO_URL, {
            redirect: 'error',
            headers: { accept: 'application/json' },
            signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_MS)])
        });
    } catch {
        signal.throwIfAborted();
        return { ready: false, reason: 'offline' };
    }
    try {
        if (response.status !== 200) {
            await response.body?.cancel().catch(() => {});
            return { ready: false, reason: 'incompatible' };
        }
        const text = await readBounded(response, MAX_INFO_BYTES);
        const info: unknown = text === undefined ? undefined : JSON.parse(text);
        if (!isRecord(info) || info.contract !== '0')
            return { ready: false, reason: 'incompatible' };
        const frame = info.frame;
        if (
            !isRecord(frame) ||
            frame.sample_rate !== SAMPLE_RATE ||
            frame.samples !== FRAME_SAMPLES ||
            frame.format !== 'f32le'
        )
            return { ready: false, reason: 'incompatible' };
        const tenants = Array.isArray(info.tenants) ? info.tenants : [];
        const haru = tenants.find((tenant) => isRecord(tenant) && tenant.name === HARU_TENANT);
        if (!isRecord(haru) || haru.text !== true) return { ready: false, reason: 'incompatible' };
        if (info.ready !== true) return { ready: false, reason: 'loading' };
        const limit = info.max_reference_bytes;
        return Number.isSafeInteger(limit) && (limit as number) > 0
            ? { ready: true, maxReferenceBytes: limit as number }
            : { ready: true };
    } catch {
        signal.throwIfAborted();
        return { ready: false, reason: 'incompatible' };
    }
}

/** PCM16 LE in, the contract's step message out: seq (u32 LE) then 3200 float32 LE samples. */
export function encodeStep(seq: number, pcm: Buffer): Buffer {
    if (pcm.length !== PCM_FRAME_BYTES) throw new EngineFailure('failure');
    const message = Buffer.allocUnsafe(STEP_BYTES);
    message.writeUInt32LE(seq, 0);
    for (let i = 0; i < FRAME_SAMPLES; i++)
        message.writeFloatLE(pcm.readInt16LE(i * 2) / 32_768, 4 + i * 4);
    return message;
}

/**
 * Parses one step reply for `seq`. Audio comes back as clamped PCM16 LE using the same 32768 scale
 * as {@link encodeStep}, so an echo is bit-exact; non-finite samples become silence.
 */
export function decodeStep(
    data: ArrayBuffer,
    seq: number,
    text: TextDecoder
): { pcm?: Buffer; text: string } {
    const reply = Buffer.from(data);
    if (reply.length < STEP_HEADER_BYTES || reply.readUInt32LE(0) !== seq)
        throw new EngineFailure('failure');
    const flags = reply[4];
    const textBytes = reply.readUInt32LE(5);
    const audioBytes = flags & 1 ? F32_FRAME_BYTES : 0;
    if (
        (!(flags & 2) && textBytes !== 0) ||
        textBytes > MAX_STEP_TEXT_BYTES ||
        reply.length !== STEP_HEADER_BYTES + textBytes + audioBytes
    )
        throw new EngineFailure('failure');
    const delta = textBytes
        ? text.decode(reply.subarray(STEP_HEADER_BYTES, STEP_HEADER_BYTES + textBytes), {
              stream: true
          })
        : '';
    if (!audioBytes) return { text: delta };
    const pcm = Buffer.allocUnsafe(PCM_FRAME_BYTES);
    const audio = STEP_HEADER_BYTES + textBytes;
    for (let i = 0; i < FRAME_SAMPLES; i++) {
        const sample = reply.readFloatLE(audio + i * 4);
        const scaled = Number.isFinite(sample) ? Math.round(sample * 32_768) : 0;
        pcm.writeInt16LE(Math.max(-32_768, Math.min(32_767, scaled)), i * 2);
    }
    return { pcm, text: delta };
}

export interface EngineStart {
    sessionId: string;
    card: string;
    maxMinutes: number;
    /** RIFF WAV bytes, already validated against the engine's reference limit. */
    reference?: Buffer;
    transcript: string;
}

export interface EngineReply {
    pcm?: Buffer;
    text: string;
    /** Engine round trip for this step in milliseconds. */
    ms: number;
}

type Expect = 'open' | 'ready' | 'step';
interface Waiter {
    expect: Expect;
    resolve: (data?: ArrayBuffer) => void;
    reject: (error: EngineFailure) => void;
}

/**
 * One duplex lane: one WebSocket and one engine conversation, at most one step in flight.
 * Any protocol violation, engine error or close is fatal and reported once via `onEnd`.
 */
export class EngineLane {
    private readonly socket: WebSocket;
    private readonly text = new TextDecoder('utf-8');
    private waiter?: Waiter;
    private opened = false;
    private running = false;
    private ended = false;
    /** Unsolicited lane endings (engine error or drop); not called for {@link close}. */
    onEnd?: (kind: Exclude<EngineFailureKind, 'closed'>) => void;

    constructor() {
        this.socket = new globalThis.WebSocket(ENGINE_SESSION_URL);
        this.socket.binaryType = 'arraybuffer';
        this.socket.addEventListener('open', () => {
            this.opened = true;
            this.settle('open');
        });
        this.socket.addEventListener('message', (event) => this.receive(event.data));
        this.socket.addEventListener('close', () => this.fail('failure'));
        this.socket.addEventListener('error', () => this.fail('failure'));
    }

    /** Sends the start and any reference audio, then waits for `ready` or `signal`. */
    async start(start: EngineStart, signal: AbortSignal): Promise<void> {
        const abort = () => this.close();
        signal.addEventListener('abort', abort, { once: true });
        try {
            if (signal.aborted) throw new EngineFailure('closed');
            if (!this.opened) await this.wait('open');
            const reference = start.reference ?? Buffer.alloc(0);
            this.socket.send(
                JSON.stringify({
                    type: 'start',
                    contract: '0',
                    session_id: start.sessionId,
                    tenant: HARU_TENANT,
                    text: true,
                    max_minutes: start.maxMinutes,
                    card: { text: start.card },
                    reference: { id: '', bytes: reference.length, transcript: start.transcript }
                })
            );
            for (let offset = 0; offset < reference.length; offset += REFERENCE_CHUNK_BYTES)
                this.socket.send(reference.subarray(offset, offset + REFERENCE_CHUNK_BYTES));
            await this.wait('ready');
            this.running = true;
        } finally {
            signal.removeEventListener('abort', abort);
        }
    }

    /** Runs one lockstep frame; a late reply is fatal with kind `timeout`. */
    async step(seq: number, pcm: Buffer, deadlineMs: number): Promise<EngineReply> {
        if (!this.running || this.waiter) throw this.fail('failure');
        const message = encodeStep(seq, pcm);
        const began = performance.now();
        const timer = setTimeout(() => this.fail('timeout'), deadlineMs);
        try {
            const reply = this.wait('step');
            this.socket.send(message);
            const data = await reply;
            const decoded = this.decode(data!, seq);
            return { ...decoded, ms: Math.round(performance.now() - began) };
        } finally {
            clearTimeout(timer);
        }
    }

    close(): void {
        if (this.ended) return;
        this.end(new EngineFailure('closed'));
    }

    private decode(data: ArrayBuffer, seq: number) {
        try {
            return decodeStep(data, seq, this.text);
        } catch {
            throw this.fail('failure');
        }
    }

    private wait(expect: Expect) {
        if (this.ended) return Promise.reject(new EngineFailure('closed'));
        return new Promise<ArrayBuffer | undefined>((resolve, reject) => {
            this.waiter = { expect, resolve, reject };
        });
    }

    private settle(expect: Expect, data?: ArrayBuffer) {
        const waiter = this.waiter;
        if (waiter?.expect !== expect) return false;
        this.waiter = undefined;
        waiter.resolve(data);
        return true;
    }

    private receive(data: unknown) {
        if (this.ended) return;
        if (data instanceof ArrayBuffer) {
            if (!this.settle('step', data)) this.fail('failure');
            return;
        }
        let message: unknown;
        try {
            if (typeof data !== 'string' || Buffer.byteLength(data) > MAX_CONTROL_BYTES)
                throw new EngineFailure('failure');
            message = JSON.parse(data);
        } catch {
            this.fail('failure');
            return;
        }
        const type = isRecord(message) ? message.type : undefined;
        if (type === 'meta' && this.running) return;
        if (
            type === 'ready' &&
            isRecord(message) &&
            Array.isArray(message.input_rates) &&
            message.input_rates.includes(SAMPLE_RATE) &&
            this.settle('ready')
        )
            return;
        this.fail(
            type === 'error' && isRecord(message) && message.code === 'timeout'
                ? 'timeout'
                : 'failure'
        );
    }

    private fail(kind: Exclude<EngineFailureKind, 'closed'>): EngineFailure {
        const failure = new EngineFailure(kind);
        if (this.ended) return failure;
        this.end(failure);
        this.onEnd?.(kind);
        return failure;
    }

    private end(failure: EngineFailure) {
        this.ended = true;
        this.running = false;
        const waiter = this.waiter;
        this.waiter = undefined;
        waiter?.reject(failure);
        try {
            if (this.socket.readyState === 1 /* OPEN */)
                this.socket.send(JSON.stringify({ type: 'close', reason: 'client' }));
            this.socket.close(1000);
        } catch {
            // The lane is already released locally; the engine frees it when the socket drops.
        }
    }
}

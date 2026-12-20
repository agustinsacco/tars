import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { GatewayError, type GatewayRequestContext } from '../gateway/gateway-types.js';

/** The renderer validates the optional preview and yields mono 24 kHz S16LE bytes. */
export type Renderer = (
    text: string,
    preview: unknown,
    signal: AbortSignal
) => AsyncIterable<Buffer>;

const start = z.strictObject({
    text: z
        .string()
        .max(480)
        .trim()
        .min(1)
        .refine((s) => [...s].length <= 240 && !/[\uD800-\uDFFF]/u.test(s)),
    preview: z.unknown().optional()
});
const cursor = z.strictObject({ id: z.uuid() });
const streams = new Map<string, SpeechStream>();
const bytesPerSecond = 24_000 * 2;
const packetBytes = bytesPerSecond / 4;

/** Preserve split samples, but never wait for another renderer read to fill a packet. */
async function* packets(render: Renderer, text: string, preview: unknown, signal: AbortSignal) {
    let bytes = 0;
    let tail: Buffer | undefined;
    for await (const chunk of render(text, preview, signal)) {
        signal.throwIfAborted();
        if (!Buffer.isBuffer(chunk) || !chunk.length) throw Error('Invalid speech output');
        bytes += chunk.length;
        if (bytes > 30 * bytesPerSecond) throw Error('Speech output too long');
        const data = tail ? Buffer.concat([tail, chunk]) : chunk;
        const end = data.length - (data.length % 2);
        tail = end < data.length ? data.subarray(end) : undefined;
        for (let offset = 0; offset < end; offset += packetBytes)
            yield data.toString('base64', offset, Math.min(end, offset + packetBytes));
    }
    if (!bytes || tail) throw Error('Incomplete speech output');
}

class SpeechStream {
    readonly id = randomUUID();
    private readonly abort = new AbortController();
    private readonly output: AsyncGenerator<string, void>;
    private readonly idle: NodeJS.Timeout;
    private readonly deadline: NodeJS.Timeout;
    private interrupt?: () => void;

    constructor(
        readonly home: string,
        readonly deviceId: string,
        render: Renderer,
        text: string,
        preview: unknown
    ) {
        this.output = packets(render, text, preview, this.abort.signal);
        this.idle = setTimeout(this.close, 15_000).unref();
        this.deadline = setTimeout(this.close, 90_000).unref();
        streams.set(this.id, this);
    }

    private finish() {
        clearTimeout(this.idle);
        clearTimeout(this.deadline);
        return streams.delete(this.id);
    }

    close = () => {
        if (!this.finish()) return;
        this.abort.abort();
        this.interrupt?.();
        void this.output.return(undefined).catch(() => {});
    };

    async read(signal: AbortSignal) {
        if (this.interrupt) throw new GatewayError(409, 'Speech read already pending');
        this.idle.refresh();
        signal.addEventListener('abort', this.close, { once: true });
        try {
            signal.throwIfAborted();
            // Settle the request even if an upstream read is slow to honor abort.
            const interrupted = new Promise<never>((_, reject) => {
                this.interrupt = () => reject(Error('Interrupted'));
            });
            const packet = await Promise.race([this.output.next(), interrupted]);
            this.abort.signal.throwIfAborted();
            if (packet.done) this.finish();
            else this.idle.refresh();
            return { id: this.id, pcm: packet.done ? '' : packet.value, done: !!packet.done };
        } catch {
            this.close();
            // Neither renderer diagnostics nor private speech may cross the gateway.
            throw new GatewayError(503, 'Speech unavailable');
        } finally {
            this.interrupt = undefined;
            signal.removeEventListener('abort', this.close);
        }
    }
}

/** Also fence streams between requests on device revocation or gateway shutdown. */
export function cancelSpeechStreams(home: string, deviceId?: string): void {
    const root = resolve(home);
    for (const stream of streams.values()) {
        if (stream.home === root && (deviceId === undefined || stream.deviceId === deviceId))
            stream.close();
    }
}

export async function handleSpeechStream(
    home: string,
    method: string,
    path: string,
    body: unknown,
    { deviceId, signal }: GatewayRequestContext,
    render: Renderer
) {
    if (!deviceId) throw new GatewayError(401, 'Unauthorized');
    if (method !== 'POST') throw new GatewayError(405, 'Method not allowed');
    const root = resolve(home);
    if (path === '/v2/studio/stream') {
        const input = start.safeParse(body);
        if (!input.success) throw new GatewayError(400, 'Expected 1–240 characters for speech');
        if (streams.size >= 2) throw new GatewayError(429, 'Speech busy');
        const { text, preview } = input.data;
        return new SpeechStream(root, deviceId, render, text, preview).read(signal);
    }
    if (path !== '/v2/studio/next' && path !== '/v2/studio/cancel')
        throw new GatewayError(404, 'Unknown speech operation');
    const input = cursor.safeParse(body);
    if (!input.success) throw new GatewayError(400, 'Expected a speech stream id');
    const stream = streams.get(input.data.id);
    if (!stream || stream.home !== root || stream.deviceId !== deviceId)
        throw new GatewayError(404, 'Speech stream not found');
    if (path === '/v2/studio/next') return stream.read(signal);
    stream.close();
    return { id: stream.id, pcm: '', done: true };
}

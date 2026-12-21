import { lstatSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';

export const PCM_FRAME_BYTES = 6400;
const MAX_LINE = 128 * 1024;
const ready = z.strictObject({ ready: z.literal(true) });
const ms = z.number().finite().min(0).max(60000);
const text = z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const frame = z.strictObject({
    partial: z.union([text, z.literal('')]).optional(),
    final: text.optional(),
    speaking: z.boolean(),
    ms,
    skipped: z.boolean().optional()
});
export type EngineReply = z.infer<typeof frame>;
export class EngineFailure extends Error {
    constructor(readonly kind: 'failure' | 'timeout' | 'closed' = 'failure') {
        super('Local voice unavailable');
    }
}

/** One serialized request per connection at a time. A malformed, late or unsolicited
 * reply poisons the connection, never the next request. No payloads in errors. */
export class EngineLane {
    private socket?: Socket;
    private closed = false;
    private pending?: { accept: (data: unknown) => void; reject: (reason: EngineFailure) => void };
    private buffer = Buffer.alloc(0);
    onEnd?: (reason: 'failure' | 'timeout') => void;
    constructor(private readonly home: string) {}
    private connect() {
        const dir = join(this.home, 'data', 'gateway', 'live');
        const path = join(dir, 'agent.sock');
        for (const item of [dir, path]) {
            const st = lstatSync(item);
            if (
                st.uid !== process.getuid?.() ||
                st.mode & 0o077 ||
                !(item === dir ? st.isDirectory() : st.isSocket())
            )
                throw new EngineFailure();
        }
        const socket = createConnection({ path });
        this.socket = socket;
        socket.on('error', () => this.close('failure'));
        socket.once('close', () => this.close('failure'));
        socket.on('data', (chunk: Buffer) => {
            if (!this.pending || chunk.length + this.buffer.length > MAX_LINE)
                return this.close('failure');
            this.buffer = Buffer.concat([this.buffer, chunk]);
            const at = this.buffer.indexOf(10);
            if (at < 0) return;
            if (at !== this.buffer.length - 1) return this.close('failure');
            try {
                const data: unknown = JSON.parse(this.buffer.toString('utf8'));
                this.buffer = Buffer.alloc(0);
                this.pending.accept(data);
            } catch {
                this.close('failure');
            }
        });
        return socket;
    }
    async request<T>(
        body: unknown,
        schema: z.ZodType<T>,
        signal: AbortSignal,
        timeout: number
    ): Promise<T> {
        if (signal.aborted || this.closed || this.pending) throw new EngineFailure('closed');
        const abort = () => this.close();
        const timer = setTimeout(() => this.close('timeout'), timeout).unref();
        signal.addEventListener('abort', abort, { once: true });
        try {
            return await new Promise<T>((resolve, reject) => {
                const socket = this.socket ?? this.connect();
                this.pending = {
                    reject,
                    accept: (data) => {
                        const result = schema.safeParse(data);
                        if (!result.success) return this.close('failure');
                        this.pending = undefined;
                        resolve(result.data);
                    }
                };
                const line = JSON.stringify(body) + '\n';
                if (Buffer.byteLength(line) > MAX_LINE) return this.close('failure');
                socket.write(line);
            });
        } catch (err) {
            this.close();
            throw err instanceof EngineFailure ? err : new EngineFailure();
        } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
        }
    }
    async start(
        settings: { language: string; pauseMs: number; adaptive?: boolean },
        signal: AbortSignal
    ) {
        await this.request({ op: 'start', ...settings }, ready, signal, 6000);
    }
    step(pcm: string, muted: boolean, signal: AbortSignal) {
        return this.request(
            {
                op: 'frame',
                pcm: muted ? Buffer.alloc(PCM_FRAME_BYTES).toString('base64') : pcm,
                muted
            },
            frame,
            signal,
            1800
        );
    }
    close(kind: 'failure' | 'timeout' | 'closed' = 'closed') {
        if (this.closed) return;
        this.closed = true;
        this.socket?.destroy();
        this.buffer = Buffer.alloc(0);
        this.pending?.reject(new EngineFailure(kind));
        this.pending = undefined;
        if (kind !== 'closed') this.onEnd?.(kind);
    }
}
async function single<T>(
    home: string,
    body: unknown,
    schema: z.ZodType<T>,
    signal: AbortSignal,
    timeout: number
) {
    const lane = new EngineLane(home);
    try {
        return await lane.request(body, schema, signal, timeout);
    } finally {
        lane.close();
    }
}
export async function probeEngine(home: string, signal: AbortSignal) {
    try {
        return await single(home, { op: 'status' }, ready, signal, 1500);
    } catch {
        signal.throwIfAborted();
        return { ready: false as const };
    }
}
export type InferenceMessage = { role: 'user' | 'assistant' | 'system'; content: string };
export interface Inference {
    messages: InferenceMessage[];
    tools?: unknown[];
    format: 'native' | 'text';
    temperature: number;
    topP: number;
    topK: number;
    context: number;
    maxTokens: number;
    thinking: boolean;
}
const inferenceReply = z.strictObject({
    text: z.string().max(8192),
    calls: z
        .array(
            z.strictObject({
                name: z.string().regex(/^[a-z_]{1,48}$/),
                args: z.record(z.string(), z.unknown())
            })
        )
        .max(2),
    ms,
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative()
});
export function voiceInfer(home: string, request: Inference, signal: AbortSignal) {
    return single(
        home,
        { op: 'infer', ...request },
        inferenceReply,
        signal,
        request.thinking ? 30000 : request.format === 'native' ? 5000 : 18000
    );
}
export function voiceRoute(home: string, request: string, signal: AbortSignal) {
    return single(
        home,
        { op: 'route', text: request },
        z.object({
            route: z.enum(['calendar', 'workers', 'skills', 'memory', 'chat', 'core', 'clarify']),
            ms
        }),
        signal,
        3000
    );
}
export function voiceAnswer(
    home: string,
    request: string,
    history: { role: 'user' | 'assistant'; text: string }[],
    signal: AbortSignal,
    style?: string
) {
    return single(
        home,
        { op: 'answer', text: request, history, style },
        z.object({ text: z.string().trim().min(1).max(1500), ms }),
        signal,
        9000
    );
}

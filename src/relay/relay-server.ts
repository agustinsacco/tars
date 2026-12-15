import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type z } from 'zod';
import {
    RelayError,
    RelayLimits,
    RelayRequest,
    type RelayOperation,
    type RelayResponse
} from './protocol.js';

/** The server only frames and routes; all relay semantics live behind this interface. */
export interface RelayHandlers {
    hello(): unknown;
    /** `signal` aborts when the peer disconnects or the server stops; long waits must honour it. */
    execute(
        operation: Exclude<RelayOperation, { op: 'hello' }>,
        signal: AbortSignal
    ): Promise<unknown>;
}

const MAX_PEERS = 64;
const MAX_PENDING_PER_PEER = 8;
const MAX_WRITE_BUFFER = 128 * 1024;
const STOP_GRACE_MS = 1000;

function zodSummary(error: z.ZodError): string {
    return error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`)
        .join('; ')
        .slice(0, 500);
}

/**
 * Owner-only relay socket: 0600 in a 0700 directory. Newline-delimited JSON. Unlike the worker
 * broker, a bad frame gets a `bad_request` reply before the connection ends, so the CLI can print
 * a reason.
 */
export class RelayServer {
    private readonly server: net.Server;
    private readonly peers = new Set<net.Socket>();
    private readonly inflight = new Map<Promise<void>, AbortController>();
    private stopping = false;
    constructor(
        private readonly socketPath: string,
        private readonly handlers: RelayHandlers,
        private readonly warn: (message: string) => void = () => undefined
    ) {
        this.server = net.createServer((peer) => this.accept(peer));
    }
    async start(): Promise<void> {
        const directory = path.dirname(this.socketPath);
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const stat = await fs.lstat(directory);
        if (
            !stat.isDirectory() ||
            stat.isSymbolicLink() ||
            (process.getuid && stat.uid !== process.getuid())
        )
            throw new Error('Unsafe relay socket directory');
        await fs.chmod(directory, 0o700);
        await this.removeStaleSocket();
        await new Promise<void>((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(this.socketPath, () => {
                this.server.off('error', reject);
                resolve();
            });
        });
        await fs.chmod(this.socketPath, 0o600);
    }
    async stop(): Promise<void> {
        this.stopping = true;
        for (const controller of this.inflight.values()) controller.abort();
        if (this.inflight.size) {
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([
                Promise.allSettled(this.inflight.keys()),
                new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_GRACE_MS)))
            ]);
            clearTimeout(timer);
        }
        for (const peer of this.peers) peer.destroy();
        if (this.server.listening)
            await new Promise<void>((resolve, reject) =>
                this.server.close((e) => (e ? reject(e) : resolve()))
            );
    }
    /** Remove only a dead socket we own; refuse to start beside a live server. */
    private async removeStaleSocket(): Promise<void> {
        const socketPath = this.socketPath;
        const stat = await fs.lstat(socketPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return null;
            throw error;
        });
        if (!stat) return;
        if (!stat.isSocket() || (process.getuid && stat.uid !== process.getuid()))
            throw new Error('Unsafe relay socket path');
        const alive = await new Promise<boolean>((resolve, reject) => {
            const probe = net.createConnection(socketPath);
            const timer = setTimeout(() => {
                probe.destroy();
                reject(new Error('Existing relay socket did not respond'));
            }, 1000);
            probe.once('connect', () => {
                clearTimeout(timer);
                probe.destroy();
                resolve(true);
            });
            probe.once('error', (error: NodeJS.ErrnoException) => {
                clearTimeout(timer);
                if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve(false);
                else reject(error);
            });
        });
        if (alive) throw new Error('A relay server already owns this Tars home');
        const after = await fs.lstat(socketPath).catch(() => null);
        if (after && after.ino === stat.ino && after.dev === stat.dev && after.isSocket())
            await fs.unlink(socketPath);
    }
    private write(peer: net.Socket, response: RelayResponse): void {
        if (peer.destroyed || !peer.writable) return;
        if (peer.writableLength > MAX_WRITE_BUFFER) {
            peer.destroy();
            return;
        }
        let frame = JSON.stringify(response) + '\n';
        if (Buffer.byteLength(frame, 'utf8') > RelayLimits.frameBytes)
            frame =
                JSON.stringify({
                    id: response.id,
                    ok: false,
                    code: 'internal',
                    error: 'Relay response too large'
                }) + '\n';
        peer.write(frame);
    }
    /** Reply, then end the connection: used for frames that cannot be trusted further. */
    private reject(peer: net.Socket, id: string, error: string): void {
        this.write(peer, { id, ok: false, code: 'bad_request', error });
        peer.end();
    }
    private accept(peer: net.Socket): void {
        this.peers.add(peer);
        const controllers = new Set<AbortController>();
        let buffer = Buffer.alloc(0);
        let rejected = false;
        peer.on('error', () => undefined);
        peer.on('close', () => {
            this.peers.delete(peer);
            for (const controller of controllers) controller.abort();
        });
        if (this.stopping || this.peers.size > MAX_PEERS) {
            this.write(peer, {
                id: 'invalid',
                ok: false,
                code: 'unavailable',
                error: 'Relay is busy or stopping'
            });
            peer.end();
            return;
        }
        peer.on('data', (chunk: Buffer) => {
            if (rejected) return;
            buffer = Buffer.concat([buffer, chunk]);
            while (!rejected) {
                const index = buffer.indexOf(10);
                if (index === -1) break;
                if (index > RelayLimits.frameBytes) break;
                const frame = buffer.subarray(0, index);
                buffer = buffer.subarray(index + 1);
                let parsed: unknown;
                try {
                    parsed = JSON.parse(frame.toString('utf8'));
                } catch {
                    rejected = true;
                    this.reject(peer, 'invalid', 'Request is not valid JSON');
                    return;
                }
                const request = RelayRequest.safeParse(parsed);
                if (!request.success) {
                    const id =
                        typeof parsed === 'object' && parsed !== null
                            ? Reflect.get(parsed, 'id')
                            : undefined;
                    rejected = true;
                    this.reject(
                        peer,
                        typeof id === 'string' && id.length <= 64 ? id : 'invalid',
                        zodSummary(request.error)
                    );
                    return;
                }
                const { id, operation } = request.data;
                if (controllers.size >= MAX_PENDING_PER_PEER) {
                    this.write(peer, {
                        id,
                        ok: false,
                        code: 'unavailable',
                        error: 'Too many pending requests on this connection'
                    });
                    continue;
                }
                const controller = new AbortController();
                controllers.add(controller);
                const task = this.dispatch(peer, id, operation, controller.signal).finally(() => {
                    controllers.delete(controller);
                    this.inflight.delete(task);
                });
                this.inflight.set(task, controller);
            }
            if (!rejected && buffer.length > RelayLimits.frameBytes) {
                rejected = true;
                buffer = Buffer.alloc(0);
                this.reject(peer, 'invalid', 'Request frame too large');
            }
        });
    }
    private async dispatch(
        peer: net.Socket,
        id: string,
        operation: RelayOperation,
        signal: AbortSignal
    ): Promise<void> {
        try {
            const data =
                operation.op === 'hello'
                    ? this.handlers.hello()
                    : await this.handlers.execute(operation, signal);
            this.write(peer, { id, ok: true, data });
        } catch (error) {
            if (error instanceof RelayError) {
                this.write(peer, {
                    id,
                    ok: false,
                    code: error.code,
                    error: error.message.slice(0, 2000)
                });
                return;
            }
            this.warn(
                `Relay ${operation.op} failed: ${error instanceof Error ? error.message : String(error)}`
            );
            this.write(peer, {
                id,
                ok: false,
                code: 'internal',
                error: 'Relay operation failed'
            });
        }
    }
}

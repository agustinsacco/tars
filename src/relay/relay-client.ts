import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { RelayError, RelayLimits, RelayResponse, type RelayOperationInput } from './protocol.js';

const CONNECT_TIMEOUT_MS = 2000;
const REQUEST_TIMEOUT_MS = 15_000;
/** Extra time a wait request gets beyond its server-side timeout. */
const WAIT_GRACE_MS = 10_000;
const DEFAULT_WAIT_MS = 18_000;

function requestTimeout(operation: RelayOperationInput): number {
    return operation.op === 'wait'
        ? (operation.timeoutMs ?? DEFAULT_WAIT_MS) + WAIT_GRACE_MS
        : REQUEST_TIMEOUT_MS;
}

/**
 * One-connection relay client for the CLI. Transport failures throw `RelayError`: a missing or
 * refusing socket is `unavailable`; server replies (including `ok:false`) are returned as is.
 */
export class RelayClient {
    private socket?: net.Socket;
    private buffer = Buffer.alloc(0);
    private readonly pending = new Map<
        string,
        {
            resolve: (value: RelayResponse) => void;
            reject: (error: Error) => void;
            timer: NodeJS.Timeout;
        }
    >();
    constructor(readonly socketPath: string) {}
    async connect(): Promise<void> {
        if (this.socket) return;
        const socket = net.createConnection(this.socketPath);
        this.socket = socket;
        socket.on('error', () => undefined);
        socket.on('close', () => {
            if (this.socket && this.socket !== socket) return;
            this.socket = undefined;
            this.failAll(new RelayError('unavailable', 'Relay disconnected before replying'));
        });
        socket.on('data', (chunk: Buffer) => this.receive(socket, chunk));
        try {
            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(
                    () => reject(new RelayError('unavailable', 'Relay connect timed out')),
                    CONNECT_TIMEOUT_MS
                );
                socket.once('error', (error: NodeJS.ErrnoException) => {
                    clearTimeout(timer);
                    reject(
                        new RelayError(
                            'unavailable',
                            error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
                                ? 'Relay socket is not running'
                                : `Relay socket unavailable (${error.code ?? 'error'})`
                        )
                    );
                });
                socket.once('connect', () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        } catch (error) {
            socket.destroy();
            if (this.socket === socket) this.socket = undefined;
            throw error;
        }
    }
    private receive(socket: net.Socket, chunk: Buffer): void {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        while (true) {
            const index = this.buffer.indexOf(10);
            if (index === -1) break;
            const frame = this.buffer.subarray(0, index);
            this.buffer = this.buffer.subarray(index + 1);
            if (index > RelayLimits.frameBytes) {
                this.failAll(new RelayError('internal', 'Relay response too large'));
                socket.destroy();
                return;
            }
            let response: RelayResponse;
            try {
                response = RelayResponse.parse(JSON.parse(frame.toString('utf8')));
            } catch {
                this.failAll(new RelayError('internal', 'Relay sent an invalid response'));
                socket.destroy();
                return;
            }
            const handler = this.pending.get(response.id);
            if (handler) {
                this.pending.delete(response.id);
                clearTimeout(handler.timer);
                handler.resolve(response);
            } else if (response.id === 'invalid' && this.pending.size === 1) {
                // The server could not read our request id (bad frame); it is the only one pending.
                const [[id, only]] = this.pending;
                this.pending.delete(id);
                clearTimeout(only.timer);
                only.resolve(response);
            }
        }
        if (this.buffer.length > RelayLimits.frameBytes) {
            this.failAll(new RelayError('internal', 'Relay response too large'));
            socket.destroy();
        }
    }
    private failAll(error: Error): void {
        for (const { reject, timer } of this.pending.values()) {
            clearTimeout(timer);
            reject(error);
        }
        this.pending.clear();
    }
    async request(operation: RelayOperationInput): Promise<RelayResponse> {
        await this.connect();
        const socket = this.socket;
        if (!socket || socket.destroyed) throw new RelayError('unavailable', 'Relay unavailable');
        const id = randomUUID(),
            frame = JSON.stringify({ id, operation }) + '\n';
        if (Buffer.byteLength(frame, 'utf8') > RelayLimits.frameBytes)
            throw new RelayError('bad_request', 'Relay request too large');
        return new Promise<RelayResponse>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(
                    new RelayError(
                        'internal',
                        'Relay request timed out; it may still have been applied'
                    )
                );
            }, requestTimeout(operation));
            this.pending.set(id, { resolve, reject, timer });
            socket.write(frame);
        });
    }
    close(): void {
        this.socket?.destroy();
        this.socket = undefined;
        this.buffer = Buffer.alloc(0);
    }
}

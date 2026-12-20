import type { IncomingMessage } from 'node:http';
import { STATUS_CODES } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { GatewayError } from './gateway-types.js';

/** The only WebSocket endpoint. The handshake carries no query, subprotocol or credential. */
export const STREAM_PATH = '/v2/realtime/socket';
/** Frames received but not yet answered. A client may pipeline this many and no more. */
export const MAX_IN_FLIGHT = 6;
/** One base64 PCM16 frame (8,536 characters) plus its JSON envelope. */
export const MAX_MESSAGE_BYTES = 9 * 1024;
/** The first message is only a session id and a ticket. */
const MAX_HELLO_BYTES = 256;
/** An accepted socket must redeem its ticket within this; tickets themselves live 10 s. */
const HELLO_MS = 5_000;
/** A pipeline that stays full this long is not keeping up with real time. */
const OVERLOAD_MS = 3_000;
/** Replies the client has not read. About two seconds of audio. */
const MAX_BUFFERED_BYTES = 16 * MAX_MESSAGE_BYTES;
/** Unauthenticated sockets plus the one lane holder. */
const MAX_CONNECTIONS = 4;
const CLOSE_GRACE_MS = 1_000;

/**
 * Why the gateway closed a stream, and the close code the client sees. Close frames carry no
 * reason text.
 */
const CLOSE_CODES = {
    /** The session was stopped deliberately. */
    stopped: 1000,
    /** The gateway is shutting down. */
    shutdown: 1001,
    /** Malformed or unauthenticated traffic, a broken pipelining bound, or a revoked device. */
    protocol: 1008,
    /** The session ended on its own: engine failure, deadline, idle gap or lifetime. */
    failed: 1011,
    /** The pipeline stayed full or the client stopped reading. */
    overload: 1013
} as const;
type StreamClose = keyof typeof CLOSE_CODES | 'lost';

/** One authenticated stream, bound to the session whose ticket opened it. */
export interface GatewayStreamLane {
    readonly deviceId: string;
    /**
     * Aborts when the session ends for any reason. `reason` is `'stop'` for a deliberate stop and
     * `'protocol'` when the client broke the frame protocol; anything else is a failure.
     */
    readonly signal: AbortSignal;
    /**
     * Handles one parsed message. Called strictly one at a time, in arrival order. Resolves with
     * the JSON reply; rejecting ends the stream. `signal` aborts when the socket is gone.
     */
    frame(message: unknown, signal: AbortSignal): Promise<unknown>;
    /** Ends the session. Idempotent. */
    stop(): void;
}

export interface GatewayStream {
    /**
     * Redeems the single-use ticket in a socket's first message. Returns `undefined` for anything
     * but a valid, unexpired, unused ticket for a running session.
     */
    openStream(hello: unknown): GatewayStreamLane | undefined;
}

interface GatewayStreamsOptions {
    stream: GatewayStream;
    isDeviceActive: (deviceId: string) => boolean;
    now: () => number;
    /** Operational log. Receives close kinds only, never tickets, ids, audio or captions. */
    log: (message: string) => void;
}

/** Answers a refused upgrade on the raw socket; the request never reaches the HTTP handler. */
export function refuseUpgrade(socket: Duplex, status: number): void {
    socket.on('error', () => {});
    socket.once('finish', () => socket.destroy());
    socket.end(
        `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}\r\n` +
            'Connection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n'
    );
}

/** ws bounds every message to `maxPayload` before it gets here. */
function messageBuffer(data: RawData): Buffer {
    if (Buffer.isBuffer(data)) return data;
    return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

class StreamConnection {
    deviceId?: string;
    private lane?: GatewayStreamLane;
    private readonly abort = new AbortController();
    /** In-flight frames, oldest first. The head stays queued until its reply is sent. */
    private readonly queue: unknown[] = [];
    private draining = false;
    private saturatedAt?: number;
    private closed = false;
    private readonly helloTimer: NodeJS.Timeout;
    private readonly onLaneEnd = () => {
        const reason: unknown = this.lane?.signal.reason;
        this.close(reason === 'stop' ? 'stopped' : reason === 'protocol' ? 'protocol' : 'failed');
    };

    constructor(
        private readonly socket: WebSocket,
        private readonly options: GatewayStreamsOptions,
        private readonly onClose: (connection: StreamConnection, kind: StreamClose) => void
    ) {
        this.helloTimer = setTimeout(() => this.close('protocol'), HELLO_MS).unref();
        socket.on('message', (data, isBinary) => this.receive(data, isBinary));
        // ws has already started closing with its own code (oversized or invalid frames).
        socket.on('error', () => this.close('protocol'));
        socket.on('close', () => this.close('lost'));
    }

    close(kind: StreamClose): void {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.helloTimer);
        this.queue.length = 0;
        this.abort.abort();
        this.lane?.signal.removeEventListener('abort', this.onLaneEnd);
        this.lane?.stop();
        this.onClose(this, kind);
        // A lost socket is gone, and a client that is not reading would never see a close frame.
        if (kind === 'lost' || kind === 'overload') {
            this.socket.terminate();
            return;
        }
        if (this.socket.readyState === this.socket.OPEN) this.socket.close(CLOSE_CODES[kind]);
        const grace = setTimeout(() => this.socket.terminate(), CLOSE_GRACE_MS).unref();
        this.socket.once('close', () => clearTimeout(grace));
    }

    private receive(data: RawData, isBinary: boolean): void {
        if (this.closed) return;
        const text = messageBuffer(data);
        if (isBinary || text.length > (this.lane ? MAX_MESSAGE_BYTES : MAX_HELLO_BYTES)) {
            this.close('protocol');
            return;
        }
        let message: unknown;
        try {
            message = JSON.parse(text.toString('utf8'));
        } catch {
            this.close('protocol');
            return;
        }
        if (!this.lane) {
            this.hello(message);
            return;
        }
        if (this.queue.length >= MAX_IN_FLIGHT) {
            this.close('protocol');
            return;
        }
        this.queue.push(message);
        if (this.queue.length === MAX_IN_FLIGHT) this.saturatedAt ??= this.options.now();
        if (this.overloaded()) {
            this.close('overload');
            return;
        }
        void this.drain();
    }

    private hello(message: unknown): void {
        let lane: GatewayStreamLane | undefined;
        try {
            lane = this.options.stream.openStream(message);
        } catch {
            lane = undefined;
        }
        if (!lane) {
            this.close('protocol');
            return;
        }
        this.lane = lane;
        this.deviceId = lane.deviceId;
        clearTimeout(this.helloTimer);
        // The ticket was issued to an authenticated device moments ago; it may be revoked since.
        if (lane.signal.aborted || !this.options.isDeviceActive(lane.deviceId)) {
            this.close('protocol');
            return;
        }
        lane.signal.addEventListener('abort', this.onLaneEnd, { once: true });
        this.send({ ready: true });
    }

    private overloaded(): boolean {
        return (
            this.saturatedAt !== undefined && this.options.now() - this.saturatedAt >= OVERLOAD_MS
        );
    }

    private async drain(): Promise<void> {
        if (this.draining) return;
        this.draining = true;
        try {
            while (!this.closed && this.queue.length) {
                let reply: unknown;
                try {
                    reply = await this.lane!.frame(this.queue[0], this.abort.signal);
                } catch {
                    // The session normally ends itself first and closes this stream via its signal.
                    this.close('failed');
                    return;
                }
                // A frame answered after the stream closed is dropped, never delivered late.
                if (this.closed) return;
                this.queue.shift();
                this.send(reply);
                if (this.queue.length <= MAX_IN_FLIGHT / 2) this.saturatedAt = undefined;
                else if (this.overloaded()) this.close('overload');
            }
        } finally {
            this.draining = false;
        }
    }

    private send(reply: unknown): void {
        if (this.closed) return;
        this.socket.send(JSON.stringify(reply), (error) => {
            if (error) this.close('lost');
        });
        if (this.socket.bufferedAmount > MAX_BUFFERED_BYTES) this.close('overload');
    }
}

/**
 * WebSocket side of the realtime lane: `/v2/realtime/socket`.
 *
 * The handshake is unauthenticated, so the caller validates host and origin first and every socket
 * must redeem a single-use ticket in its first message before anything else is accepted. After
 * `{ready:true}` each text message is one frame; frames are answered in order, one at a time, with
 * at most {@link MAX_IN_FLIGHT} outstanding. Any violation, a full pipeline that does not recover,
 * an unread backlog, socket loss, revocation or shutdown closes the socket and stops the session
 * that owns it. Nothing is buffered across sockets and no frame is ever replayed. Compression and
 * subprotocols are never negotiated.
 */
export class GatewayStreams {
    private readonly server = new WebSocketServer({
        noServer: true,
        perMessageDeflate: false,
        maxPayload: MAX_MESSAGE_BYTES,
        clientTracking: false
    });
    private readonly connections = new Set<StreamConnection>();

    constructor(private readonly options: GatewayStreamsOptions) {}

    /** Completes the handshake for an upgrade whose host and origin the caller has validated. */
    accept(request: IncomingMessage, socket: Duplex, head: Buffer): void {
        if (request.method !== 'GET') throw new GatewayError(405, 'Method not allowed');
        if (request.headers['sec-websocket-protocol'] !== undefined)
            throw new GatewayError(400, 'Subprotocols are not supported');
        if (this.connections.size >= MAX_CONNECTIONS) {
            // Half-open handshakes cannot reserve all slots for the entire hello deadline.
            // Never evict a connection that already redeemed its ticket.
            const waiting = [...this.connections].find((peer) => !peer.deviceId);
            if (!waiting) throw new GatewayError(503, 'Too many realtime streams');
            waiting.close('overload');
        }
        this.server.handleUpgrade(request, socket, head, (webSocket) => {
            const connection = new StreamConnection(webSocket, this.options, (closed, kind) => {
                this.connections.delete(closed);
                if (kind === 'protocol' || kind === 'overload')
                    this.options.log(`Gateway realtime stream closed: ${kind}`);
            });
            this.connections.add(connection);
        });
    }

    /** Revocation: closes the device's stream and stops its session. */
    closeDevice(deviceId: string): void {
        for (const connection of [...this.connections])
            if (connection.deviceId === deviceId) connection.close('protocol');
    }

    /** Closes streams whose device was revoked elsewhere or whose trusted session expired. */
    closeInactive(): void {
        for (const connection of [...this.connections])
            if (connection.deviceId && !this.options.isDeviceActive(connection.deviceId))
                connection.close('protocol');
    }

    /** Shutdown: closes every stream and stops the sessions they own. */
    close(): void {
        for (const connection of [...this.connections]) connection.close('shutdown');
    }
}

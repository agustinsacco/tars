import type { Diagnostics } from './diagnostics.js';
import { ApprovalError } from '../harness/approvals.js';
import type { TurnLog } from '../harness/turn-log.js';
import type { SavedNote } from '../memory/ledger.js';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import { isDeviceTokenShape } from './gateway-secrets.js';
import { serveOAuthReturn, serveOAuthResult, type OAuthReturn } from './oauth-return.js';
import { resolveWebRoot, serveStatic } from './gateway-static.js';
import {
    GatewayStreams,
    STREAM_PATH,
    refuseUpgrade,
    type GatewayStream
} from './gateway-stream.js';
import {
    GatewayStore,
    gatewayDatabasePath,
    TRUSTED_SESSION_TTL_MS,
    type GatewayDevice
} from './gateway-store.js';
import { GatewayTurns, MAX_ATTACHMENTS } from './gateway-turns.js';
import {
    GatewayError,
    type GatewayHandle,
    type GatewayRequestContext,
    type GatewayRun
} from './gateway-types.js';

export const DEFAULT_GATEWAY_PORT = 7820;
export const GATEWAY_PROTOCOL_VERSION = 2;
export const MAX_JSON_BYTES = 64 * 1024;
const MAX_TURN_BODY_BYTES = 6 * 1024 * 1024;
const HISTORY_PAGE_SIZE = 50;
/** Five minutes of 16 kHz mono 16-bit PCM plus header. */
export const DEFAULT_MAX_AUDIO_BYTES = 10 * 1024 * 1024;
export const HISTORY_LIMIT = 200;
const LOOPBACK_BIND_ADDRESSES = new Set(['127.0.0.1', '::1']);
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const AUDIO_TYPES = new Set(['audio/wav', 'audio/wave', 'audio/x-wav']);
const OWNED_PATHS =
    /^\/v2\/(hello|pair\/[^/]+|turns(\/.*)?|history|events|approvals\/[^/]+|devices(\/.*)?)$/;
/** Shorter than the phone's 15 second request limit. */
const EVENT_WAIT_MS = 8_000;
const MAX_EVENT_WAITS = 6;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TRUSTED_COOKIE = '__Host-tars';
const REVOCATION_POLL_MS = 1000;
const MAX_FAILED_INVITE_CODES = 5;
const STOP_GRACE_MS = 2000;

export interface GatewayServerOptions {
    diagnostics?: Diagnostics;
    /** Live view of turns from every surface. */
    turnLog?: TurnLog;
    /** Runs or drops a prepared change. Throws ApprovalError when it is no longer waiting. */
    onApproval?: (id: string, decision: 'approve' | 'decline') => void;
    /** Tars home; gateway state lives in `<home>/data/gateway/`. */
    home: string;
    run: GatewayRun;
    /** Reads what became of a memory that a turn saved. */
    savedNote?: (id: string, revision: number) => SavedNote;
    handle: GatewayHandle;
    /** Serves the realtime WebSocket. Without it every upgrade is handled as a plain request. */
    stream?: GatewayStream;
    oauthReturn?: OAuthReturn;
    onDeviceRevoked?: (deviceId: string) => void;
    /** Loopback TCP port. 0 picks a free port. */
    port?: number;
    /** Only loopback addresses are accepted; remote access goes through a private HTTPS proxy. */
    bindAddress?: '127.0.0.1' | '::1';
    /**
     * Host names the private HTTPS reverse proxy presents, for example the Tailscale Serve name.
     * Requests whose Host header is neither loopback nor listed are refused (DNS rebinding guard).
     */
    allowedHosts?: string[];
    /** Name reported by `GET /v2/hello`. Defaults to the OS host name. */
    hostName?: string;
    /** Web bundle directory; `null` serves an explicit "not installed" page. */
    webRoot?: string | null;
    turnTimeoutMs?: number;
    maxAudioBytes?: number;
    /** Operational log. Never receives tokens, secrets or private turn text. */
    log?: (message: string) => void;
    now?: () => number;
}

const PairStartBody = z.object({
    code: z.string().max(32),
    name: z.string().max(200)
});
const PairClaimBody = z.object({
    id: z.string().max(64),
    secret: z.string().max(128)
});
const HostProofBody = z.strictObject({
    device: z.string().regex(/^[0-9a-f]{64}$/),
    nonce: z.string().regex(/^[0-9a-f]{64}$/)
});
const HistoryBody = z.strictObject({
    before: z
        .string()
        .regex(/^[A-Za-z0-9_-]{8,128}\.(user|assistant)$/)
        .optional(),
    query: z.string().max(200).optional()
});
const EventsBody = z.strictObject({
    epoch: z.string().max(64).optional(),
    after: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    wait: z.boolean().optional()
});
const ApprovalBody = z.strictObject({ decision: z.enum(['approve', 'decline']) });
const AttachmentBody = z.strictObject({ name: z.string(), mime: z.string(), data: z.string() });
const TurnBody = z.object({
    id: z.string().max(128),
    text: z.string(),
    voice: z
        .strictObject({
            transcript: z.string().min(1).max(32000),
            instructions: z.string().trim().max(1000),
            live: z.boolean().optional(),
            overlap: z.literal(true).optional()
        })
        .optional(),
    private: z.boolean().optional(),
    // Bound the list before generating validation errors for individual entries.
    attachments: z
        .custom<unknown[]>((files) => Array.isArray(files) && files.length <= MAX_ATTACHMENTS)
        .pipe(z.array(AttachmentBody))
        .optional()
});

class FixedWindowLimiter {
    private windowStart = 0;
    private used = 0;
    constructor(
        private readonly limit: number,
        private readonly windowMs: number,
        private readonly now: () => number
    ) {}
    take(): boolean {
        const now = this.now();
        if (now - this.windowStart >= this.windowMs) {
            this.windowStart = now;
            this.used = 0;
        }
        this.used += 1;
        return this.used <= this.limit;
    }
}

function cleanDeviceName(name: string): string {
    const cleaned = Array.from(
        name
            .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
            .trim()
            .replace(/\s+/g, ' ')
    )
        .slice(0, 64)
        .join('');
    if (!cleaned) throw new GatewayError(400, 'Device name is required');
    return cleaned;
}

function zodMessage(error: z.ZodError): string {
    return error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
        .join('; ');
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
    const result = schema.safeParse(value);
    if (!result.success)
        throw new GatewayError(400, `Invalid request: ${zodMessage(result.error)}`);
    return result.data;
}

function hostnameOf(hostHeader: string): string {
    const host = hostHeader.trim().toLowerCase();
    if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1);
    const colon = host.lastIndexOf(':');
    return colon >= 0 ? host.slice(0, colon) : host;
}

// Tailscale Serve preserves Host but need not send X-Forwarded-Proto. Host has already
// been allowlisted; never enable ambient credentials for the loopback HTTP listener.
function trustedHost(request: IncomingMessage): string | null {
    const host = request.headers.host!.toLowerCase();
    const proto = request.headers['x-forwarded-proto'];
    if (LOOPBACK_HOSTNAMES.has(hostnameOf(host)) || (proto !== undefined && proto !== 'https'))
        return null;
    return host;
}

/**
 * CSP source for the realtime socket. Older browser engines do not match `'self'` against
 * WebSocket schemes. Built only from an allowlisted host with a numeric port.
 */
function streamSource(hostHeader: string): string | undefined {
    const host = hostHeader.trim().toLowerCase();
    if (!/^(\[::1\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(host)) return undefined;
    return `${LOOPBACK_HOSTNAMES.has(hostnameOf(host)) ? 'ws' : 'wss'}://${host}`;
}

function checkTrustedRequest(request: IncomingMessage): string {
    const host = trustedHost(request);
    const site = request.headers['sec-fetch-site'];
    const origin = request.headers.origin;
    if (
        !host ||
        (site !== undefined && site !== 'same-origin') ||
        ((request.method !== 'GET' || origin !== undefined) && origin !== `https://${host}`)
    )
        throw new GatewayError(403, 'Trusted sessions require same-origin HTTPS');
    return host;
}

function setTrustedCookie(response: ServerResponse, token: string): void {
    const maxAge = token ? TRUSTED_SESSION_TTL_MS / 1000 : 0;
    response.setHeader(
        'Set-Cookie',
        `${TRUSTED_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`
    );
}

function setCommonHeaders(response: ServerResponse, viaHttps: boolean): void {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader(
        'Permissions-Policy',
        'microphone=(self), camera=(), geolocation=(), payment=(), usb=()'
    );
    if (viaHttps) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
    if (response.headersSent || response.destroyed) return;
    const body = JSON.stringify(value);
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(body)),
        'Cache-Control': 'no-store'
    });
    response.end(body);
}

function sendError(response: ServerResponse, status: number, message: string): void {
    if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
    if (status === 413) response.setHeader('Connection', 'close');
    sendJson(response, status, { error: message });
}

/**
 * Owner gateway for the web and mobile apps. Listens on loopback only; a private HTTPS reverse
 * proxy (for example Tailscale Serve) provides remote reach and TLS. Owns enrollment, device
 * authentication and revocation, turns, history and the static web bundle, and forwards every
 * other authenticated `/v2` request to the injected `handle`.
 */
export class GatewayServer {
    private readonly server: http.Server;
    private readonly store: GatewayStore;
    private readonly turns: GatewayTurns;
    private readonly streams?: GatewayStreams;
    private readonly options: GatewayServerOptions;
    private readonly now: () => number;
    private readonly allowedHosts: Set<string>;
    private readonly webRoot: string | null;
    private readonly hostName: string;
    private readonly requests = new Map<string, Set<AbortController>>();
    private readonly fenced = new Set<string>();
    private readonly eventWaits = new Map<string, number>();
    private readonly pairStartLimiter: FixedWindowLimiter;
    private readonly pairClaimLimiter: FixedWindowLimiter;
    private readonly hostProofLimiter: FixedWindowLimiter;
    private failedInviteCodes = 0;
    private lastDataVersion = -1;
    private watcher: NodeJS.Timeout | undefined;
    private boundPort = 0;
    private stopping = false;

    constructor(options: GatewayServerOptions) {
        const bindAddress = options.bindAddress ?? '127.0.0.1';
        if (!LOOPBACK_BIND_ADDRESSES.has(bindAddress))
            throw new Error('Gateway may only bind a loopback address');
        this.options = { ...options, bindAddress };
        this.now = options.now ?? Date.now;
        this.allowedHosts = new Set([
            ...LOOPBACK_HOSTNAMES,
            ...(options.allowedHosts ?? []).map((host) => host.trim().toLowerCase()).filter(Boolean)
        ]);
        this.webRoot = options.webRoot === undefined ? resolveWebRoot() : options.webRoot;
        this.hostName = options.hostName ?? os.hostname();
        this.pairStartLimiter = new FixedWindowLimiter(10, 60_000, this.now);
        this.pairClaimLimiter = new FixedWindowLimiter(120, 60_000, this.now);
        this.hostProofLimiter = new FixedWindowLimiter(60, 60_000, this.now);
        this.store = new GatewayStore(gatewayDatabasePath(options.home), { now: this.now });
        this.turns = new GatewayTurns(this.store, options.run, {
            diagnostics: options.diagnostics,
            log: options.turnLog,
            deviceName: (id) => this.store.listDevices().find((device) => device.id === id)?.name,
            timeoutMs: options.turnTimeoutMs,
            savedNote: options.savedNote,
            onError: (turnId, error, isPrivate) =>
                this.log(
                    isPrivate
                        ? `Gateway private turn ${turnId} failed`
                        : `Gateway turn ${turnId} failed: ${error instanceof Error ? error.message : String(error)}`
                )
        });
        for (const id of this.store.revokedDeviceIds()) this.fenced.add(id);
        this.server = http.createServer({ maxHeaderSize: 16 * 1024 }, (request, response) => {
            void this.onRequest(request, response);
        });
        if (options.stream) {
            this.streams = new GatewayStreams({
                stream: options.stream,
                isDeviceActive: (deviceId) => this.store.isDeviceActive(deviceId),
                now: this.now,
                log: (message) => this.log(message)
            });
            this.server.on('upgrade', (request, socket, head) =>
                this.onUpgrade(request, socket, head)
            );
        }
        this.server.headersTimeout = 15_000;
        this.server.requestTimeout = 120_000;
        this.server.keepAliveTimeout = 5_000;
    }

    get port(): number {
        return this.boundPort;
    }

    async start(): Promise<{ port: number }> {
        await new Promise<void>((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(
                this.options.port ?? DEFAULT_GATEWAY_PORT,
                this.options.bindAddress,
                () => {
                    this.server.off('error', reject);
                    resolve();
                }
            );
        });
        const address = this.server.address();
        this.boundPort = typeof address === 'object' && address ? address.port : 0;
        this.lastDataVersion = this.store.dataVersion();
        this.watcher = setInterval(() => {
            this.pollRevocations();
            this.closeInactiveStreams();
        }, REVOCATION_POLL_MS);
        this.watcher.unref();
        return { port: this.boundPort };
    }

    async stop(): Promise<void> {
        if (this.stopping) return;
        this.stopping = true;
        clearInterval(this.watcher);
        for (const controllers of this.requests.values())
            for (const controller of controllers) controller.abort(new Error('Gateway stopping'));
        // Upgraded sockets are not HTTP connections; the listener cannot close until they end.
        this.streams?.close();
        const closed = this.server.listening
            ? new Promise<void>((resolve) => this.server.close(() => resolve()))
            : Promise.resolve();
        this.server.closeIdleConnections();
        const grace = setTimeout(() => this.server.closeAllConnections(), STOP_GRACE_MS);
        await this.turns.stop();
        await closed;
        clearTimeout(grace);
        this.store.close();
    }

    private log(message: string): void {
        this.options.log?.(message);
    }

    /** Picks up revocations committed by the owner CLI in another process. */
    private pollRevocations(): void {
        try {
            const version = this.store.dataVersion();
            if (version === this.lastDataVersion) return;
            this.lastDataVersion = version;
            for (const id of this.store.revokedDeviceIds())
                if (!this.fenced.has(id)) this.fence(id);
        } catch (error) {
            this.log(
                `Gateway revocation check failed: ${error instanceof Error ? error.message : String(error)}`
            );
        }
    }

    /** A stream authenticates once, so its device is rechecked for revocation and expiry. */
    private closeInactiveStreams(): void {
        try {
            this.streams?.closeInactive();
        } catch (error) {
            this.log(
                `Gateway stream check failed: ${error instanceof Error ? error.message : String(error)}`
            );
        }
    }

    private fence(deviceId: string): void {
        this.fenced.add(deviceId);
        this.turns.fenceDevice(deviceId);
        this.streams?.closeDevice(deviceId);
        this.options.onDeviceRevoked?.(deviceId);
        for (const controller of this.requests.get(deviceId) ?? [])
            controller.abort(new Error('Device revoked'));
        this.log(`Gateway device ${deviceId} revoked; its work was stopped`);
    }

    private async onRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const viaHttps = request.headers['x-forwarded-proto'] === 'https';
        setCommonHeaders(response, viaHttps);
        try {
            if (this.stopping) throw new GatewayError(503, 'Gateway is shutting down');
            const hostHeader = request.headers.host;
            if (!hostHeader || !this.allowedHosts.has(hostnameOf(hostHeader)))
                throw new GatewayError(421, 'Unknown host');
            const url = new URL(request.url ?? '/', 'http://gateway.invalid');
            const pathname = url.pathname;
            const method = (request.method ?? 'GET').toUpperCase();
            if (pathname === '/oauth-return') {
                await serveOAuthReturn(request, response, this.options.oauthReturn);
                return;
            }
            if (
                method === 'GET' &&
                (pathname === '/oauth-result/complete' || pathname === '/oauth-result/failed')
            ) {
                serveOAuthResult(response, pathname === '/oauth-result/complete');
                return;
            }
            if (pathname === '/v2' || pathname.startsWith('/v2/')) {
                this.checkSameOrigin(request, hostHeader);
                await this.api(request, response, method, pathname);
                return;
            }
            if (method !== 'GET' && method !== 'HEAD')
                throw new GatewayError(405, 'Method not allowed');
            serveStatic(
                this.webRoot,
                pathname,
                method,
                response,
                this.streams ? streamSource(hostHeader) : undefined
            );
        } catch (error) {
            this.fail(response, error);
        }
    }

    /**
     * The realtime socket is the only upgrade. The handshake carries no credential, so the host
     * must be allowlisted and the exact app origin is mandatory, also for native clients. Fetch
     * metadata is not consulted: a browser cannot forge Origin, and engines differ on whether a
     * WebSocket handshake carries `Sec-Fetch-Site` at all.
     */
    private onUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
        try {
            if (this.stopping) throw new GatewayError(503, 'Gateway is shutting down');
            const hostHeader = request.headers.host;
            if (!hostHeader || !this.allowedHosts.has(hostnameOf(hostHeader)))
                throw new GatewayError(421, 'Unknown host');
            if (request.url !== STREAM_PATH) throw new GatewayError(404, 'Not found');
            const host = hostHeader.trim().toLowerCase();
            const origin = request.headers.origin;
            if (
                origin !== `https://${host}` &&
                !(LOOPBACK_HOSTNAMES.has(hostnameOf(host)) && origin === `http://${host}`)
            )
                throw new GatewayError(403, 'Cross-origin request refused');
            this.streams!.accept(request, socket, head);
        } catch (error) {
            if (!(error instanceof GatewayError))
                this.log(
                    `Gateway upgrade failed: ${error instanceof Error ? error.message : String(error)}`
                );
            refuseUpgrade(socket, error instanceof GatewayError ? error.status : 500);
        }
    }

    private fail(response: ServerResponse, error: unknown): void {
        if (error instanceof GatewayError) {
            sendError(response, error.status, error.message);
            return;
        }
        this.log(
            `Gateway request failed: ${error instanceof Error ? error.message : String(error)}`
        );
        sendError(response, 500, 'Internal error');
    }

    /**
     * Browser requests to the API must come from the app's own origin. Native clients send no
     * Origin header. Trusted web requests additionally require a custom header and HTTPS.
     */
    private checkSameOrigin(request: IncomingMessage, hostHeader: string): void {
        if (request.headers['sec-fetch-site'] === 'cross-site')
            throw new GatewayError(403, 'Cross-site request refused');
        const origin = request.headers.origin;
        if (origin === undefined) return;
        let parsed: URL;
        try {
            parsed = new URL(origin);
        } catch {
            throw new GatewayError(403, 'Cross-origin request refused');
        }
        const loopback = LOOPBACK_HOSTNAMES.has(hostnameOf(hostHeader));
        const schemeAllowed =
            parsed.protocol === 'https:' || (loopback && parsed.protocol === 'http:');
        if (!schemeAllowed || parsed.host.toLowerCase() !== hostHeader.trim().toLowerCase())
            throw new GatewayError(403, 'Cross-origin request refused');
    }

    private async readBody(
        request: IncomingMessage,
        method: string,
        turn = false
    ): Promise<unknown> {
        const length = request.headers['content-length'];
        const chunked = request.headers['transfer-encoding'] !== undefined;
        if (!chunked && (length === undefined || length === '0')) return undefined;
        if (method === 'GET' || method === 'HEAD')
            throw new GatewayError(400, 'GET requests cannot have a body');
        const type = (request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        const isAudio = AUDIO_TYPES.has(type);
        if (turn && isAudio) throw new GatewayError(415, 'Use application/json');
        if (type !== 'application/json' && !isAudio)
            throw new GatewayError(415, 'Use application/json or audio/wav');
        const limit = isAudio
            ? (this.options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES)
            : turn
              ? MAX_TURN_BODY_BYTES
              : MAX_JSON_BYTES;
        if (length !== undefined && Number(length) > limit)
            throw new GatewayError(413, 'Request body is too large');
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
            size += buffer.length;
            if (size > limit) throw new GatewayError(413, 'Request body is too large');
            chunks.push(buffer);
        }
        const body = Buffer.concat(chunks);
        if (isAudio) return body;
        let value: unknown;
        try {
            value = JSON.parse(body.toString('utf8'));
        } catch {
            if (size > MAX_JSON_BYTES) throw new GatewayError(413, 'Request body is too large');
            throw new GatewayError(400, 'Request body is not valid JSON');
        }
        if (
            size > MAX_JSON_BYTES &&
            !(
                value &&
                typeof value === 'object' &&
                'attachments' in value &&
                Array.isArray(value.attachments) &&
                value.attachments.length
            )
        )
            throw new GatewayError(413, 'Request body is too large');
        return value;
    }

    private authenticate(request: IncomingMessage): GatewayDevice {
        // An explicit Authorization header is authoritative, even if malformed. Never
        // silently switch to another device via an ambient browser cookie.
        const trustedId = request.headers['x-tars-trusted'];
        if (request.headers.authorization === undefined && trustedId !== undefined) {
            const host = checkTrustedRequest(request);
            const prefix = `${TRUSTED_COOKIE}=`;
            const cookies = request.headers.cookie
                ?.split(/;\s*/)
                .filter((entry) => entry.startsWith(prefix));
            const token = cookies?.length === 1 ? cookies[0].slice(prefix.length) : '';
            const device = token && this.store.authenticate(token, host);
            if (!device || device.id !== trustedId) throw new GatewayError(401, 'Unauthorized');
            return device;
        }
        const match = /^Bearer ([^\s]+)$/.exec(request.headers.authorization ?? '');
        const token = match?.[1];
        const device = token && isDeviceTokenShape(token) ? this.store.authenticate(token) : null;
        if (!device) throw new GatewayError(401, 'Unauthorized');
        return device;
    }

    private async api(
        request: IncomingMessage,
        response: ServerResponse,
        method: string,
        pathname: string
    ): Promise<void> {
        if (pathname === '/v2/hello') {
            if (method !== 'GET') throw new GatewayError(405, 'Method not allowed');
            sendJson(response, 200, {
                version: GATEWAY_PROTOCOL_VERSION,
                host: this.hostName,
                fingerprint: this.store.fingerprint(),
                ...(trustedHost(request) && { trustedSessions: true })
            });
            return;
        }
        if (pathname === '/v2/pair/proof') {
            if (method !== 'POST') throw new GatewayError(405, 'Method not allowed');
            if (!this.hostProofLimiter.take())
                throw new GatewayError(429, 'Too many attempts; try again shortly');
            const input = parse(HostProofBody, await this.readBody(request, method));
            const proof = this.store.proveHost(input.device, input.nonce);
            if (!proof) throw new GatewayError(404, 'Not found');
            sendJson(response, 200, { proof });
            return;
        }
        if (pathname === '/v2/pair/start' || pathname === '/v2/pair/claim') {
            if (method !== 'POST') throw new GatewayError(405, 'Method not allowed');
            const body = await this.readBody(request, method);
            sendJson(
                response,
                200,
                pathname === '/v2/pair/start'
                    ? this.pairStart(body)
                    : this.pairClaim(body, request, response)
            );
            return;
        }
        // Authenticate before reading the body, so unauthenticated clients cannot upload.
        const device = this.authenticate(request);
        const body = await this.readBody(
            request,
            method,
            method === 'POST' && pathname === '/v2/turns'
        );
        // Uploads can outlive logout or owner revocation.
        if (!this.store.isDeviceActive(device.id)) throw new GatewayError(401, 'Unauthorized');
        const trusted = request.headers.authorization === undefined;
        if (trusted && pathname === '/v2/session') {
            if (method !== 'GET') throw new GatewayError(405, 'Method not allowed');
            sendJson(response, 200, { deviceId: device.id });
            return;
        }
        if (OWNED_PATHS.test(pathname)) {
            await this.owned(response, method, pathname, body, device, trusted);
            return;
        }
        await this.delegate(response, method, pathname, body, device);
    }

    private pairStart(body: unknown): { id: string; secret: string } {
        if (!this.pairStartLimiter.take())
            throw new GatewayError(429, 'Too many pairing attempts; try again shortly');
        const input = parse(PairStartBody, body);
        const name = cleanDeviceName(input.name);
        let started: { id: string; secret: string } | null;
        try {
            started = this.store.startPairing(input.code, name);
        } catch (error) {
            if (error instanceof Error && /Too many pairings/.test(error.message))
                throw new GatewayError(429, error.message);
            throw error;
        }
        if (!started) {
            this.failedInviteCodes += 1;
            if (this.failedInviteCodes >= MAX_FAILED_INVITE_CODES) {
                this.failedInviteCodes = 0;
                this.store.revokeInvites();
                this.log('Gateway invite revoked after repeated wrong pairing codes');
            }
            throw new GatewayError(403, 'Pairing code is invalid or expired');
        }
        this.failedInviteCodes = 0;
        this.log(`Gateway pairing ${started.id} is waiting for owner approval`);
        return started;
    }

    private pairClaim(
        body: unknown,
        request: IncomingMessage,
        response: ServerResponse
    ):
        | { pending: true }
        | { token: string; deviceId: string }
        | { trusted: true; deviceId: string } {
        if (!this.pairClaimLimiter.take())
            throw new GatewayError(429, 'Too many pairing attempts; try again shortly');
        const input = parse(PairClaimBody, body);
        const trusted = request.headers['x-tars-trusted'];
        if (
            trusted !== undefined &&
            (trusted !== 'enroll' || request.headers.authorization !== undefined)
        )
            throw new GatewayError(400, 'Invalid trusted session request');
        const host = trusted ? checkTrustedRequest(request) : null;
        const result = this.store.claimPairing(input.id, input.secret, host);
        switch (result.kind) {
            case 'pending':
                return { pending: true };
            case 'issued':
                this.log(`Gateway device ${result.deviceId} enrolled`);
                if (host) {
                    setTrustedCookie(response, result.token);
                    return { trusted: true, deviceId: result.deviceId };
                }
                return { token: result.token, deviceId: result.deviceId };
            case 'declined':
                throw new GatewayError(403, 'Pairing was declined');
            case 'expired':
                throw new GatewayError(410, 'Pairing expired; start again');
            case 'claimed':
                throw new GatewayError(409, 'Pairing was already claimed');
            case 'not_found':
                throw new GatewayError(404, 'Pairing not found');
        }
    }

    private async owned(
        response: ServerResponse,
        method: string,
        pathname: string,
        body: unknown,
        device: GatewayDevice,
        trusted: boolean
    ): Promise<void> {
        const segments = pathname.split('/').slice(2);
        const [resource, id, action] = segments;
        if (resource === 'history' && segments.length === 1) {
            if (method === 'POST') {
                const page = this.turns.history(
                    device.id,
                    HISTORY_PAGE_SIZE + 1,
                    parse(HistoryBody, body)
                );
                sendJson(response, 200, {
                    messages: page.slice(-HISTORY_PAGE_SIZE),
                    more: page.length > HISTORY_PAGE_SIZE
                });
                return;
            }
            if (method !== 'GET') throw new GatewayError(405, 'Method not allowed');
            const latest = this.turns.history(device.id, HISTORY_LIMIT + 1);
            sendJson(response, 200, {
                messages: latest.slice(-HISTORY_LIMIT),
                more: latest.length > HISTORY_LIMIT
            });
            return;
        }
        if (resource === 'events' && segments.length === 1) {
            if (method !== 'POST') throw new GatewayError(405, 'Method not allowed');
            await this.events(response, device, parse(EventsBody, body));
            return;
        }
        if (resource === 'approvals' && segments.length === 2) {
            if (method !== 'POST') throw new GatewayError(405, 'Method not allowed');
            const { decision } = parse(ApprovalBody, body);
            try {
                if (!this.options.onApproval) throw new GatewayError(404, 'Not found');
                this.options.onApproval(decodeURIComponent(id), decision);
            } catch (error) {
                if (error instanceof ApprovalError) throw new GatewayError(410, error.message);
                throw error;
            }
            sendJson(response, 200, { ok: true });
            return;
        }
        if (resource === 'devices') {
            if (segments.length === 1 && method === 'GET') {
                sendJson(response, 200, {
                    devices: this.store
                        .listDevices()
                        .map((entry) => ({ ...entry, current: entry.id === device.id }))
                });
                return;
            }
            if (segments.length === 2 && method === 'DELETE') {
                if (!DEVICE_ID_PATTERN.test(id) || !this.store.revokeDevice(id))
                    throw new GatewayError(404, 'Device not found');
                this.fence(id);
                if (trusted && id === device.id) setTrustedCookie(response, '');
                sendJson(response, 200, { id, revoked: true });
                return;
            }
            throw new GatewayError(segments.length <= 2 ? 405 : 404, 'Not found');
        }
        if (resource === 'turns') {
            if (segments.length === 1 && method === 'POST') {
                const input = parse(TurnBody, body);
                const { view, created } = this.turns.submit(device.id, input);
                sendJson(response, created ? 202 : 200, { id: view.id, state: view.state });
                return;
            }
            if (segments.length === 2 && method === 'GET') {
                sendJson(response, 200, this.turns.view(device.id, decodeTurnId(id)));
                return;
            }
            if (segments.length === 3 && action === 'cancel' && method === 'POST') {
                sendJson(response, 200, await this.turns.cancel(device.id, decodeTurnId(id)));
                return;
            }
            if (segments.length <= 2 || (segments.length === 3 && action === 'cancel'))
                throw new GatewayError(405, 'Method not allowed');
        }
        throw new GatewayError(404, 'Not found');
    }

    /** Answers at once when something changed, otherwise holds the request for a few seconds. */
    private async events(
        response: ServerResponse,
        device: GatewayDevice,
        { after, epoch, wait }: z.infer<typeof EventsBody>
    ): Promise<void> {
        const log = this.options.turnLog;
        if (!log) throw new GatewayError(404, 'Not found');
        const waiting = this.eventWaits.get(device.id) ?? 0;
        if (wait && epoch === log.epoch) {
            if (waiting >= MAX_EVENT_WAITS)
                throw new GatewayError(429, 'Too many open connections from this device');
            this.eventWaits.set(device.id, waiting + 1);
            try {
                await this.whileConnected(response, device.id, (signal) =>
                    log.wait(after, EVENT_WAIT_MS, signal)
                );
            } finally {
                const left = (this.eventWaits.get(device.id) ?? 1) - 1;
                if (left > 0) this.eventWaits.set(device.id, left);
                else this.eventWaits.delete(device.id);
            }
        }
        if (!this.store.isDeviceActive(device.id)) throw new GatewayError(401, 'Unauthorized');
        sendJson(response, 200, log.changes(after, epoch));
    }

    /** Aborts `work` when the client leaves, the device is revoked or the gateway stops. */
    private async whileConnected<T>(
        response: ServerResponse,
        deviceId: string,
        work: (signal: AbortSignal) => Promise<T>
    ): Promise<T> {
        const controller = new AbortController();
        const onClose = () => {
            if (!response.writableFinished) controller.abort(new Error('Client disconnected'));
        };
        response.on('close', onClose);
        let controllers = this.requests.get(deviceId);
        if (!controllers) this.requests.set(deviceId, (controllers = new Set()));
        controllers.add(controller);
        try {
            return await work(controller.signal);
        } finally {
            response.off('close', onClose);
            controllers.delete(controller);
            if (controllers.size === 0) this.requests.delete(deviceId);
        }
    }

    private interrupted(deviceId: string): GatewayError {
        return this.store.isDeviceActive(deviceId)
            ? new GatewayError(503, 'Request was interrupted')
            : new GatewayError(401, 'Unauthorized');
    }

    private async delegate(
        response: ServerResponse,
        method: string,
        pathname: string,
        body: unknown,
        device: GatewayDevice
    ): Promise<void> {
        await this.whileConnected(response, device.id, async (signal) => {
            const context: GatewayRequestContext = { deviceId: device.id, signal };
            let result: unknown;
            try {
                result = await this.options.handle(method, pathname, body, context);
            } catch (error) {
                if (signal.aborted) throw this.interrupted(device.id);
                if (error instanceof GatewayError) throw error;
                if (error instanceof Error)
                    throw new GatewayError(400, error.message.slice(0, 300) || 'Invalid request');
                throw error;
            }
            // Revocation fences in-flight work: a response computed for a revoked device is dropped.
            if (signal.aborted || !this.store.isDeviceActive(device.id))
                throw this.interrupted(device.id);
            if (result === undefined) throw new GatewayError(404, 'Not found');
            if (Buffer.isBuffer(result)) {
                if (response.headersSent || response.destroyed) return;
                response.writeHead(200, {
                    'Content-Type': 'audio/wav',
                    'Content-Length': String(result.length),
                    'Cache-Control': 'no-store'
                });
                response.end(result);
                return;
            }
            sendJson(response, 200, result);
        });
    }
}

function decodeTurnId(raw: string): string {
    try {
        return decodeURIComponent(raw);
    } catch {
        throw new GatewayError(400, 'Invalid turn id');
    }
}

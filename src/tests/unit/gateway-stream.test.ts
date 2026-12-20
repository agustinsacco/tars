import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayServer, type GatewayServerOptions } from '../../gateway/gateway-server.js';
import { approvePairing, createPairingInvite, revokeGatewayDevice } from '../../gateway/index.js';
import { GatewayStore, gatewayDatabasePath } from '../../gateway/gateway-store.js';
import {
    MAX_IN_FLIGHT,
    MAX_MESSAGE_BYTES,
    STREAM_PATH,
    type GatewayStream,
    type GatewayStreamLane
} from '../../gateway/gateway-stream.js';

const TICKET = 'correct-ticket-never-logged';
const PCM = Buffer.alloc(6400, 7).toString('base64');
const homes: string[] = [];
const servers: GatewayServer[] = [];
const clients: WebSocket[] = [];

/** In-memory session behind the real gateway socket. Frames echo unless a test holds them. */
class FakeLane implements GatewayStreamLane {
    private readonly ended = new AbortController();
    readonly signal = this.ended.signal;
    readonly stop = vi.fn(() => this.end('stop'));
    readonly received: unknown[] = [];
    readonly signals: AbortSignal[] = [];
    active = 0;
    mostActive = 0;
    held: (() => void)[] | undefined;
    reply: (message: unknown) => unknown = (message) => ({ ...(message as object), ms: 1 });

    constructor(readonly deviceId: string) {}

    end(reason: 'stop' | 'protocol' | 'failure' | 'timeout') {
        this.ended.abort(reason);
    }

    async frame(message: unknown, signal: AbortSignal) {
        this.received.push(message);
        this.signals.push(signal);
        this.mostActive = Math.max(this.mostActive, ++this.active);
        try {
            if (this.held) await new Promise<void>((resolve) => this.held!.push(resolve));
            return this.reply(message);
        } finally {
            this.active--;
        }
    }

    /** Lets the oldest held frame answer. */
    async release(count = 1) {
        for (let i = 0; i < count; i++) {
            await vi.waitFor(() => expect(this.held!.length).toBeGreaterThan(0));
            this.held!.shift()!();
        }
    }
}

function fakeStream(deviceId: () => string) {
    const lanes: FakeLane[] = [];
    const openStream = vi.fn<GatewayStream['openStream']>((hello) => {
        const { id, ticket } = (hello ?? {}) as { id?: string; ticket?: string };
        if (id !== 'session' || ticket !== TICKET) return undefined;
        const lane = new FakeLane(deviceId());
        lanes.push(lane);
        return lane;
    });
    return { openStream, lanes, lane: () => lanes.at(-1)! };
}

async function startGateway(overrides: Partial<GatewayServerOptions> = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-gateway-stream-'));
    homes.push(home);
    let deviceId = '';
    const stream = fakeStream(() => deviceId);
    const log = vi.fn<(message: string) => void>();
    const server = new GatewayServer({
        home,
        run: async () => '',
        handle: async () => ({ ok: true }),
        port: 0,
        webRoot: null,
        stream,
        log,
        ...overrides
    });
    servers.push(server);
    const { port } = await server.start();
    const base = `http://127.0.0.1:${port}`;
    const post = async (target: string, body: unknown) =>
        (
            await fetch(`${base}/v2/${target}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body)
            })
        ).json() as Promise<Record<string, string>>;
    const pairing = await post('pair/start', {
        code: createPairingInvite(home).code,
        name: 'Phone'
    });
    approvePairing(home, pairing.id);
    const device = await post('pair/claim', pairing);
    deviceId = device.deviceId;
    log.mockClear();
    return {
        home,
        port,
        server,
        stream,
        log,
        base,
        token: device.token,
        deviceId,
        setDevice: (id: string) => (deviceId = id)
    };
}

interface Client {
    socket: WebSocket;
    messages: unknown[];
    /** Resolves with the close code; 1006 means the socket dropped without a close frame. */
    closed: Promise<number>;
    send: (message: unknown) => void;
    frame: (seq: number) => void;
}

function dial(
    port: number,
    { target = STREAM_PATH, protocols = undefined as string[] | undefined, ...headers } = {} as {
        target?: string;
        protocols?: string[];
        [header: string]: string | string[] | undefined;
    }
) {
    const sent: Record<string, string> = {};
    for (const [name, value] of Object.entries({ origin: `http://127.0.0.1:${port}`, ...headers }))
        if (typeof value === 'string') sent[name] = value;
    const socket = new WebSocket(`ws://127.0.0.1:${port}${target}`, protocols, {
        perMessageDeflate: false,
        headers: sent
    });
    clients.push(socket);
    return socket;
}

/** The HTTP status of a refused handshake. */
function refused(port: number, options?: Parameters<typeof dial>[1]): Promise<number> {
    return new Promise((resolve, reject) => {
        const socket = dial(port, options);
        socket.on('unexpected-response', (_request, response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
        });
        socket.on('open', () => reject(new Error('handshake accepted')));
        socket.on('error', () => {});
    });
}

async function connect(port: number, options?: Parameters<typeof dial>[1]): Promise<Client> {
    const socket = dial(port, options);
    const messages: unknown[] = [];
    socket.on('message', (data, isBinary) =>
        messages.push(isBinary ? data : JSON.parse(String(data)))
    );
    socket.on('error', () => {});
    const closed = new Promise<number>((resolve) => socket.on('close', (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
    });
    const send = (message: unknown) => socket.send(JSON.stringify(message));
    return { socket, messages, closed, send, frame: (seq) => send({ seq, pcm: PCM }) };
}

/** Resolves once the gateway has processed everything this client sent so far. */
function settled(client: Client): Promise<void> {
    return new Promise((resolve) => {
        client.socket.once('pong', () => resolve());
        client.socket.ping();
    });
}

async function ready(port: number): Promise<Client> {
    const client = await connect(port);
    client.send({ id: 'session', ticket: TICKET });
    await vi.waitFor(() => expect(client.messages).toEqual([{ ready: true }]));
    client.messages.length = 0;
    return client;
}

afterEach(async () => {
    vi.useRealTimers();
    for (const client of clients.splice(0)) client.terminate();
    for (const server of servers.splice(0)) await server.stop();
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe('gateway realtime socket', () => {
    it('refuses every upgrade but the exact same-origin socket request', async () => {
        const { port, stream, log } = await startGateway({ allowedHosts: ['stark.example.test'] });
        const local = `127.0.0.1:${port}`;
        const remote = { host: 'stark.example.test', origin: 'https://stark.example.test' };
        const cases: [number, Parameters<typeof dial>[1]][] = [
            [421, { host: 'evil.example.test', origin: 'https://evil.example.test' }],
            [404, { target: '/v2/realtime/socket?ticket=x' }],
            [404, { target: '/v2/realtime/socket/' }],
            [404, { target: '/v2/realtime/frame' }],
            [404, { target: '/' }],
            [403, { origin: undefined }],
            [403, { origin: 'null' }],
            [403, { origin: `http://localhost:${port}` }],
            [403, { origin: `http://${local}/` }],
            [403, { origin: `http://${local}.evil.test` }],
            [403, { origin: `ws://${local}` }],
            [403, { ...remote, origin: 'http://stark.example.test' }],
            [403, { ...remote, origin: 'https://stark.example.test:8443' }],
            [403, { ...remote, origin: 'https://STARK.example.test' }],
            [403, { ...remote, origin: 'https://evil.example.test' }],
            [403, { ...remote, origin: `http://${local}` }],
            [400, { protocols: ['tars'] }]
        ];
        for (const [status, options] of cases)
            expect([options, await refused(port, options)]).toEqual([options, status]);
        expect(stream.openStream).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalled();

        // Accepted handshakes negotiate no subprotocol or extension and are still unauthenticated.
        for (const options of [
            undefined,
            { 'sec-fetch-site': 'same-origin' },
            { origin: `https://${local}` },
            remote,
            { host: 'STARK.example.test', origin: 'https://stark.example.test' },
            { host: 'stark.example.test:8443', origin: 'https://stark.example.test:8443' },
            { authorization: 'Bearer ignored', cookie: '__Host-tars=ignored' }
        ]) {
            const client = await connect(port, options);
            expect(client.socket.protocol).toBe('');
            expect(client.socket.extensions).toBe('');
            client.socket.close();
            await client.closed;
        }
        expect(stream.openStream).not.toHaveBeenCalled();
    });

    it('keeps upgrades as plain requests when no stream is configured', async () => {
        const { port } = await startGateway({ stream: undefined });
        expect(await refused(port)).toBe(401);
        expect((await fetch(`http://127.0.0.1:${port}${STREAM_PATH}`)).status).toBe(401);
    });

    it('accepts nothing before a valid ticket and gives each socket one bounded chance', async () => {
        const { port, stream, log } = await startGateway();
        const attempts: ((client: Client) => void)[] = [
            (client) => client.socket.send('not json'),
            (client) => client.socket.send(Buffer.from(JSON.stringify({ id: 'session' }))),
            (client) => client.send({ id: 'session', ticket: 'wrong' }),
            (client) => client.send({ id: 'other', ticket: TICKET }),
            (client) => client.send({ id: 'session', ticket: TICKET, pad: 'x'.repeat(256) }),
            (client) => client.frame(0),
            (client) => client.socket.send('x'.repeat(MAX_MESSAGE_BYTES + 1))
        ];
        for (const attempt of attempts) {
            const client = await connect(port);
            attempt(client);
            // ws itself answers a message over the payload limit with 1009.
            expect([1008, 1009]).toContain(await client.closed);
            expect(client.messages).toEqual([]);
        }
        expect(stream.lanes).toHaveLength(0);

        // A failed attempt does not let the same socket try again.
        const retry = await connect(port);
        retry.send({ id: 'session', ticket: 'wrong' });
        retry.send({ id: 'session', ticket: TICKET });
        expect(await retry.closed).toBe(1008);
        expect(stream.lanes).toHaveLength(0);

        const thrown = await connect(port);
        stream.openStream.mockImplementationOnce(() => {
            throw new Error('store down');
        });
        thrown.send({ id: 'session', ticket: TICKET });
        expect(await thrown.closed).toBe(1008);

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const silent = await connect(port);
        await vi.advanceTimersByTimeAsync(4_999);
        expect(silent.socket.readyState).toBe(WebSocket.OPEN);
        await vi.advanceTimersByTimeAsync(1);
        expect(await silent.closed).toBe(1008);
        vi.useRealTimers();

        const logged = JSON.stringify(log.mock.calls);
        expect(log).toHaveBeenCalledWith('Gateway realtime stream closed: protocol');
        expect(logged).not.toContain(TICKET);
        expect(logged).not.toContain('wrong');
        expect(logged).not.toContain('session');
    });

    it('answers pipelined frames in order, one at a time, and never more than six in flight', async () => {
        const { port, stream, log } = await startGateway();
        const client = await ready(port);
        const lane = stream.lane();
        expect(stream.openStream).toHaveBeenCalledWith({ id: 'session', ticket: TICKET });

        lane.held = [];
        lane.reply = (message) => {
            const { seq } = message as { seq: number };
            return { seq, pcm: PCM, ms: 70, ...(seq % 2 ? { caption: `c${seq}` } : {}) };
        };
        for (let seq = 0; seq < MAX_IN_FLIGHT; seq++) client.frame(seq);
        await settled(client);
        expect(lane.received).toHaveLength(1);
        expect(client.messages).toEqual([]);

        // Each reply frees one slot, so the client may keep the pipeline topped up.
        for (let seq = MAX_IN_FLIGHT; seq < 20; seq++) {
            await lane.release();
            await vi.waitFor(() => expect(client.messages).toHaveLength(seq - MAX_IN_FLIGHT + 1));
            client.frame(seq);
        }
        await lane.release(MAX_IN_FLIGHT);
        await vi.waitFor(() => expect(client.messages).toHaveLength(20));
        expect(client.messages).toEqual(
            Array.from({ length: 20 }, (_, seq) =>
                seq % 2 ? { seq, pcm: PCM, ms: 70, caption: `c${seq}` } : { seq, pcm: PCM, ms: 70 }
            )
        );
        expect(lane.received).toEqual(Array.from({ length: 20 }, (_, seq) => ({ seq, pcm: PCM })));
        expect(lane.mostActive).toBe(1);
        expect(lane.stop).not.toHaveBeenCalled();

        // A seventh frame in flight is a protocol error: the stream closes and its session stops.
        client.messages.length = 0;
        for (let seq = 20; seq <= 20 + MAX_IN_FLIGHT; seq++) client.frame(seq);
        expect(await client.closed).toBe(1008);
        expect(lane.stop).toHaveBeenCalledTimes(1);
        expect(lane.signals.at(-1)!.aborted).toBe(true);
        // The frame being answered when the stream closed is dropped, not delivered late.
        await lane.release();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(client.messages).toEqual([]);
        expect(lane.received).toHaveLength(21);

        const logged = JSON.stringify(log.mock.calls);
        expect(logged).not.toContain(PCM.slice(0, 32));
        expect(logged).not.toContain('c1');
        expect(logged).not.toContain(TICKET);
    });

    it('rejects malformed traffic after the ticket and stops the session', async () => {
        const { port, stream } = await startGateway();
        const attempts: ((client: Client) => void)[] = [
            (client) => client.socket.send('{"seq":'),
            (client) => client.socket.send(Buffer.from(JSON.stringify({ seq: 0, pcm: PCM }))),
            (client) => client.socket.send('x'.repeat(MAX_MESSAGE_BYTES + 1))
        ];
        for (const attempt of attempts) {
            const client = await ready(port);
            attempt(client);
            expect([1008, 1009]).toContain(await client.closed);
            expect(client.messages).toEqual([]);
            expect(stream.lane().stop).toHaveBeenCalledTimes(1);
            expect(stream.lane().received).toEqual([]);
        }
        // One whole frame with its envelope fits the message limit.
        expect(JSON.stringify({ seq: 11_250, pcm: PCM }).length).toBeLessThan(MAX_MESSAGE_BYTES);

        // A frame the session rejects without ending itself still ends the stream.
        const client = await ready(port);
        stream.lane().frame = async () => {
            throw new Error('rejected');
        };
        client.frame(0);
        expect(await client.closed).toBe(1011);
        expect(stream.lane().stop).toHaveBeenCalledTimes(1);
    });

    it('closes a pipeline that stays full and a client that stops reading', async () => {
        let now = Date.now();
        const { port, stream, log } = await startGateway({ now: () => now });
        const fill = (client: Client, from: number, count: number) => {
            for (let seq = from; seq < from + count; seq++) client.frame(seq);
            return settled(client);
        };

        // Full, then drained to half: the overload clock restarts.
        let client = await ready(port);
        let lane = stream.lane();
        lane.held = [];
        await fill(client, 0, MAX_IN_FLIGHT);
        await lane.release(3);
        await vi.waitFor(() => expect(client.messages).toHaveLength(3));
        now += 3_000;
        await fill(client, 6, 3);
        await lane.release(6);
        await vi.waitFor(() => expect(client.messages).toHaveLength(9));
        expect(client.socket.readyState).toBe(WebSocket.OPEN);
        expect(lane.stop).not.toHaveBeenCalled();

        // Full and never down to half for three seconds: dropped without a close frame.
        await fill(client, 9, MAX_IN_FLIGHT);
        await lane.release(2);
        await vi.waitFor(() => expect(client.messages).toHaveLength(11));
        await fill(client, 15, 2);
        now += 2_999;
        await lane.release(1);
        await vi.waitFor(() => expect(client.messages).toHaveLength(12));
        expect(lane.stop).not.toHaveBeenCalled();
        now += 1;
        await lane.release(1);
        expect(await client.closed).toBe(1006);
        expect(lane.stop).toHaveBeenCalledTimes(1);
        expect(lane.received).toHaveLength(13);
        expect(log).toHaveBeenLastCalledWith('Gateway realtime stream closed: overload');

        // Overload is also noticed when the next frame arrives.
        client = await ready(port);
        lane = stream.lane();
        lane.held = [];
        await fill(client, 0, MAX_IN_FLIGHT);
        await lane.release(1);
        await vi.waitFor(() => expect(client.messages).toHaveLength(1));
        now += 3_000;
        client.frame(6);
        expect(await client.closed).toBe(1006);
        expect(lane.stop).toHaveBeenCalledTimes(1);

        // Replies nobody reads are not buffered without bound.
        client = await ready(port);
        lane = stream.lane();
        lane.reply = () => ({ pad: 'x'.repeat(8 << 20) });
        client.socket.pause();
        for (let seq = 0; seq < 4; seq++) client.frame(seq);
        await vi.waitFor(() => expect(lane.stop).toHaveBeenCalledTimes(1), { timeout: 5_000 });
        expect(lane.received.length).toBeLessThanOrEqual(4);
    });

    it('stops the session when the socket is lost and closes the socket when the session ends', async () => {
        const { port, stream } = await startGateway();

        let client = await ready(port);
        let lane = stream.lane();
        lane.held = [];
        client.frame(0);
        await vi.waitFor(() => expect(lane.received).toHaveLength(1));
        client.socket.terminate();
        await vi.waitFor(() => expect(lane.stop).toHaveBeenCalledTimes(1));
        expect(lane.signals[0].aborted).toBe(true);

        client = await ready(port);
        lane = stream.lane();
        client.socket.close(1000);
        await vi.waitFor(() => expect(lane.stop).toHaveBeenCalledTimes(1));

        for (const [reason, code] of [
            ['stop', 1000],
            ['protocol', 1008],
            ['failure', 1011],
            ['timeout', 1011]
        ] as const) {
            client = await ready(port);
            lane = stream.lane();
            lane.held = [];
            client.frame(0);
            await vi.waitFor(() => expect(lane.received).toHaveLength(1));
            lane.end(reason);
            expect(await client.closed).toBe(code);
            await lane.release();
            expect(client.messages).toEqual([]);
        }

        // A session that ended between the ticket check and the socket being bound.
        stream.openStream.mockImplementationOnce(() => {
            const ended = new FakeLane('gone');
            ended.end('stop');
            stream.lanes.push(ended);
            return ended;
        });
        client = await connect(port);
        client.send({ id: 'session', ticket: TICKET });
        expect(await client.closed).toBe(1008);
        expect(client.messages).toEqual([]);
    });

    it('closes the stream of a revoked or expired device and refuses an inactive one', async () => {
        let now = Date.now();
        const { port, stream, base, token, deviceId, home, setDevice } = await startGateway({
            now: () => now,
            allowedHosts: ['stark.example.test']
        });

        let client = await ready(port);
        const revoked = await fetch(`${base}/v2/devices/${deviceId}`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${token}` }
        });
        expect(revoked.status).toBe(200);
        expect(await client.closed).toBe(1008);
        expect(stream.lane().stop).toHaveBeenCalledTimes(1);

        client = await connect(port);
        client.send({ id: 'session', ticket: TICKET });
        expect(await client.closed).toBe(1008);
        expect(client.messages).toEqual([]);
        expect(stream.lane().stop).toHaveBeenCalledTimes(1);

        const store = new GatewayStore(gatewayDatabasePath(home), { now: () => now });
        try {
            const enroll = (host: string | null) => {
                const pairing = store.startPairing(store.createInvite().code, 'Browser')!;
                store.decidePairing(pairing.id, 'approve');
                const claim = store.claimPairing(pairing.id, pairing.secret, host);
                if (claim.kind !== 'issued') throw new Error('not issued');
                return claim.deviceId;
            };

            // Revoked by the owner CLI in another process.
            const phone = enroll(null);
            setDevice(phone);
            client = await ready(port);
            revokeGatewayDevice(home, phone);
            expect(await client.closed).toBe(1008);
            expect(stream.lane().stop).toHaveBeenCalledTimes(1);

            // A trusted browser session that expires while its stream is open.
            setDevice(enroll('stark.example.test'));
            client = await ready(port);
            await new Promise((resolve) => setTimeout(resolve, 1_100));
            expect(client.socket.readyState).toBe(WebSocket.OPEN);
            now += 30 * 24 * 60 * 60 * 1000;
            expect(await client.closed).toBe(1008);
            expect(stream.lane().stop).toHaveBeenCalledTimes(1);
        } finally {
            store.close();
        }
    });

    it('bounds concurrent sockets and closes them all on shutdown', async () => {
        const { port, stream, server } = await startGateway();
        const held = [await ready(port), await connect(port), await connect(port)];
        held.push(await connect(port));
        expect(await refused(port)).toBe(503);
        held[1].socket.close();
        await held[1].closed;
        held[1] = await connect(port);
        expect(await refused(port)).toBe(503);

        const stopping = server.stop();
        expect(await Promise.all(held.map((client) => client.closed))).toEqual([
            1001, 1001, 1001, 1001
        ]);
        await stopping;
        expect(stream.lane().stop).toHaveBeenCalledTimes(1);
    });

    it('names the socket in the web app CSP only for a well-formed allowlisted host', async () => {
        const webRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-gateway-stream-web-'));
        homes.push(webRoot);
        fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><p>app</p>');
        const csp = async (port: number, host?: string) => {
            const policy = await new Promise<string>((resolve, reject) => {
                http.get(
                    {
                        host: '127.0.0.1',
                        port,
                        path: '/',
                        agent: false,
                        headers: host ? { host } : {}
                    },
                    (response) => {
                        response.resume();
                        resolve(String(response.headers['content-security-policy']));
                    }
                ).on('error', reject);
            });
            return policy.split('; ').find((directive) => directive.startsWith('connect-src'));
        };
        const { port } = await startGateway({ webRoot, allowedHosts: ['stark.example.test'] });
        expect(await csp(port)).toBe(`connect-src 'self' ws://127.0.0.1:${port}`);
        expect(await csp(port, 'stark.example.test')).toBe(
            "connect-src 'self' wss://stark.example.test"
        );
        expect(await csp(port, 'Stark.Example.Test:8443')).toBe(
            "connect-src 'self' wss://stark.example.test:8443"
        );
        expect(await csp(port, 'stark.example.test:1 ; script-src *')).toBe("connect-src 'self'");
        const plain = await startGateway({ webRoot, stream: undefined });
        expect(await csp(plain.port)).toBe("connect-src 'self'");
    });
});

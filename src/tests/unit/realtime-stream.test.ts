import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const engine = vi.hoisted(() => ({ port: 0 }));
vi.mock('../../realtime/profile.js', () => ({
    realtimeProfile: async () => ({ style: 'calm and dry' })
}));
// The owner-only unix socket is replaced by a loopback engine; everything else is the real path.
vi.mock('../../realtime/transport.js', async () => {
    const { default: Socket } = await import('ws');
    return {
        engineInfo: (_home: string, signal: AbortSignal) =>
            fetch(`http://127.0.0.1:${engine.port}/duplex/v1/info`, { signal }),
        engineSocket: () =>
            new Socket(`ws://127.0.0.1:${engine.port}/duplex/v1/session`, {
                perMessageDeflate: false
            })
    };
});

import { GatewayServer } from '../../gateway/gateway-server.js';
import { approvePairing, createPairingInvite, revokeGatewayDevice } from '../../gateway/index.js';
import { MAX_IN_FLIGHT, STREAM_PATH } from '../../gateway/gateway-stream.js';
import { RealtimeSessions, type RealtimeTrace } from '../../realtime/session.js';

const CAPTION = 'spoken words never logged';
const FRAME_SAMPLES = 3200;

/** Contract v0 engine on a real socket: answers `ready`, then echoes each step with a caption. */
class FakeEngine {
    readonly server = http.createServer((request, response) => {
        response.setHeader('content-type', 'application/json');
        response.end(
            JSON.stringify({
                contract: '0',
                tenants: [{ name: 'haru', text: true }],
                frame: { sample_rate: 24_000, samples: FRAME_SAMPLES, format: 'f32le' },
                ready: true
            })
        );
    });
    private readonly sockets = new WebSocketServer({ server: this.server });
    /** Sequence numbers in the order the engine saw them. */
    readonly steps: number[] = [];
    lanes = 0;
    open = 0;
    busy = 0;
    mostBusy = 0;
    stepMs = 0;
    silent = false;

    constructor() {
        this.sockets.on('connection', (socket) => {
            this.lanes++;
            this.open++;
            socket.on('close', () => this.open--);
            socket.on('message', (data, isBinary) => {
                if (!isBinary) {
                    const message = JSON.parse(String(data)) as { type: string };
                    if (message.type === 'start')
                        socket.send(
                            JSON.stringify({ type: 'ready', text: true, input_rates: [24_000] })
                        );
                    return;
                }
                const step = data as Buffer;
                const seq = step.readUInt32LE(0);
                this.steps.push(seq);
                this.mostBusy = Math.max(this.mostBusy, ++this.busy);
                if (this.silent) return;
                const text = Buffer.from(seq === 0 ? CAPTION : '');
                const head = Buffer.alloc(9);
                head.writeUInt32LE(seq, 0);
                head[4] = 1 | (text.length ? 2 : 0);
                head.writeUInt32LE(text.length, 5);
                setTimeout(() => {
                    this.busy--;
                    if (socket.readyState === WebSocket.OPEN)
                        socket.send(Buffer.concat([head, text, step.subarray(4)]));
                }, this.stepMs);
            });
        });
    }

    async start() {
        await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
        engine.port = (this.server.address() as AddressInfo).port;
    }

    async stop() {
        for (const socket of this.sockets.clients) socket.terminate();
        await new Promise((resolve) => this.server.close(resolve));
    }
}

function pcmFrame(fill: number): string {
    const pcm = Buffer.alloc(FRAME_SAMPLES * 2);
    for (let i = 0; i < FRAME_SAMPLES; i++)
        pcm.writeInt16LE(((i * 37 + fill * 101) % 65536) - 32768, i * 2);
    return pcm.toString('base64');
}

let fake: FakeEngine;
let home: string;
let gateway: GatewayServer;
let sessions: RealtimeSessions;
let trace: ReturnType<typeof vi.fn<RealtimeTrace>>;
let log: ReturnType<typeof vi.fn<(message: string) => void>>;
const sockets: WebSocket[] = [];

beforeEach(async () => {
    fake = new FakeEngine();
    await fake.start();
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-realtime-stream-'));
    trace = vi.fn<RealtimeTrace>();
    log = vi.fn<(message: string) => void>();
    sessions = new RealtimeSessions(home, () => trace);
    gateway = new GatewayServer({
        home,
        port: 0,
        webRoot: null,
        run: async () => '',
        handle: (method, target, body, context) => sessions.handle(method, target, body, context),
        stream: sessions,
        onDeviceRevoked: (deviceId) => sessions.stop(deviceId),
        log
    });
    await gateway.start();
});

afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    sessions.stop();
    await gateway.stop();
    await fake.stop();
    fs.rmSync(home, { recursive: true, force: true });
});

async function pair(name: string) {
    const base = `http://127.0.0.1:${gateway.port}/v2/`;
    const json = { 'content-type': 'application/json' };
    const open = async (target: string, body: unknown) =>
        (
            await fetch(base + target, {
                method: 'POST',
                headers: json,
                body: JSON.stringify(body)
            })
        ).json() as Promise<Record<string, string>>;
    const pairing = await open('pair/start', { code: createPairingInvite(home).code, name });
    approvePairing(home, pairing.id);
    const { token, deviceId } = await open('pair/claim', pairing);
    const api = async (target: string, body?: unknown) => {
        const response = await fetch(base + target, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { ...json, authorization: `Bearer ${token}` },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return {
            status: response.status,
            json: (await response.json()) as Record<string, unknown>
        };
    };
    return { api, deviceId, token };
}

interface Stream {
    socket: WebSocket;
    messages: Record<string, unknown>[];
    closed: Promise<number>;
    send: (message: unknown) => void;
}

async function dial(): Promise<Stream> {
    const socket = new WebSocket(`ws://127.0.0.1:${gateway.port}${STREAM_PATH}`, {
        perMessageDeflate: false,
        origin: `http://127.0.0.1:${gateway.port}`
    });
    sockets.push(socket);
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(String(data))));
    socket.on('error', () => {});
    const closed = new Promise<number>((resolve) => socket.on('close', (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
    });
    return { socket, messages, closed, send: (message) => socket.send(JSON.stringify(message)) };
}

/** Start, ticket, socket, hello: the whole client sequence up to `{ready:true}`. */
async function talk(device: Awaited<ReturnType<typeof pair>>) {
    const { json: started } = await device.api('realtime/start', { consent: true });
    const id = started.id as string;
    const ticket = (await device.api('realtime/ticket', { id })).json.ticket as string;
    const stream = await dial();
    stream.send({ id, ticket });
    await vi.waitFor(() => expect(stream.messages).toEqual([{ ready: true }]));
    stream.messages.length = 0;
    return { id, ticket, stream };
}

describe('realtime streaming from a paired device to the engine', () => {
    it('streams pipelined frames in order over one authenticated socket', async () => {
        const phone = await pair('Phone');
        expect((await phone.api('realtime/status')).json).toEqual({
            available: true,
            stream: 1,
            profile: { style: 'calm and dry', reference: false }
        });
        const { id, ticket, stream } = await talk(phone);
        expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);

        // Bounded pipelining: keep six frames in flight, send the next as each reply arrives.
        fake.stepMs = 5;
        const total = 30;
        let sent = 0;
        const top = () => {
            while (sent < total && sent - stream.messages.length < MAX_IN_FLIGHT)
                stream.send({ seq: sent, pcm: pcmFrame(sent++) });
        };
        stream.socket.on('message', top);
        top();
        await vi.waitFor(() => expect(stream.messages).toHaveLength(total), { timeout: 5_000 });
        expect(stream.messages).toEqual(
            Array.from({ length: total }, (_, seq) => ({
                seq,
                pcm: pcmFrame(seq),
                ms: expect.any(Number),
                ...(seq === 0 ? { caption: CAPTION } : {})
            }))
        );
        expect(fake.steps).toEqual(Array.from({ length: total }, (_, seq) => seq));
        expect(fake.mostBusy).toBe(1);
        expect(fake.lanes).toBe(1);

        // The ticket was spent on this socket and the session accepts no second one.
        expect((await phone.api('realtime/ticket', { id })).status).toBe(409);
        const replay = await dial();
        replay.send({ id, ticket });
        expect(await replay.closed).toBe(1008);
        expect(replay.messages).toEqual([]);
        expect(stream.socket.readyState).toBe(WebSocket.OPEN);

        // The existing stop request ends the session and with it the socket.
        expect((await phone.api('realtime/stop', { id })).json).toEqual({ stopped: true });
        expect(await stream.closed).toBe(1000);
        await vi.waitFor(() => expect(fake.open).toBe(0));

        const recorded = JSON.stringify([log.mock.calls, trace.mock.calls]);
        for (const secret of [ticket, CAPTION, pcmFrame(0).slice(0, 24), phone.token])
            expect(recorded).not.toContain(secret);
        expect(trace.mock.calls.map(([event]) => event)).toEqual([
            'start',
            ...Array.from({ length: total }, () => 'frame'),
            'stop'
        ]);
    });

    it('binds the ticket to its session and device and never opens a second socket', async () => {
        const phone = await pair('Phone');
        const laptop = await pair('Laptop');
        const { json: started } = await phone.api('realtime/start', { consent: true });
        const id = started.id as string;
        // Another paired device cannot obtain a ticket for the session, even knowing its id.
        expect((await laptop.api('realtime/ticket', { id })).status).toBe(404);
        const unauthenticated = await fetch(`http://127.0.0.1:${gateway.port}/v2/realtime/ticket`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id })
        });
        expect(unauthenticated.status).toBe(401);

        const first = (await phone.api('realtime/ticket', { id })).json.ticket as string;
        const second = (await phone.api('realtime/ticket', { id })).json.ticket as string;
        for (const hello of [
            { id, ticket: first },
            { id, ticket: second.slice(0, -1) },
            { id: '7d3f5f0e-6c1c-4a55-9d53-0c2f1f6f1e11', ticket: second },
            { id, ticket: second, device: laptop.deviceId }
        ]) {
            const stream = await dial();
            stream.send(hello);
            // A frame sent without waiting for ready is never run.
            stream.send({ seq: 0, pcm: pcmFrame(0) });
            expect(await stream.closed).toBe(1008);
            expect(stream.messages).toEqual([]);
        }
        expect(fake.steps).toEqual([]);

        // The failed attempts did not spend the valid ticket.
        const stream = await dial();
        stream.send({ id, ticket: second });
        await vi.waitFor(() => expect(stream.messages).toEqual([{ ready: true }]));
        stream.send({ seq: 0, pcm: pcmFrame(0) });
        await vi.waitFor(() => expect(stream.messages).toHaveLength(2));
        expect((await laptop.api('realtime/status')).json).toMatchObject({ reason: 'busy' });
    });

    it('ends the session on socket loss, protocol errors and revocation, and never resumes it', async () => {
        const phone = await pair('Phone');
        const laptop = await pair('Laptop');

        // Socket loss mid-frame frees the lane for another device.
        let { id, stream } = await talk(phone);
        fake.silent = true;
        stream.send({ seq: 0, pcm: pcmFrame(0) });
        await vi.waitFor(() => expect(fake.steps).toEqual([0]));
        stream.socket.terminate();
        await vi.waitFor(() => expect(fake.open).toBe(0));
        expect(trace).toHaveBeenLastCalledWith('stop', id, expect.any(Number), undefined);
        expect((await phone.api('realtime/ticket', { id })).status).toBe(404);
        expect((await phone.api('realtime/frame', { id, seq: 0, pcm: pcmFrame(0) })).status).toBe(
            404
        );
        expect((await laptop.api('realtime/status')).json).toMatchObject({ available: true });
        fake.silent = false;

        // Malformed, out-of-order and excess frames each end the stream and its session.
        const violations: ((stream: Stream) => void)[] = [
            (s) => s.send({ seq: 0, pcm: 'AAAA' }),
            (s) => s.send({ seq: 0, pcm: pcmFrame(0), id: 'x' }),
            (s) => s.send({ seq: 0, pcm: pcmFrame(0).slice(0, -4) + '!!!!' }),
            (s) => s.send({ seq: 1, pcm: pcmFrame(1) }),
            (s) => s.socket.send(Buffer.alloc(6400)),
            (s) => {
                fake.silent = true;
                for (let seq = 0; seq <= MAX_IN_FLIGHT; seq++) s.send({ seq, pcm: pcmFrame(seq) });
            }
        ];
        for (const violate of violations) {
            ({ id, stream } = await talk(phone));
            violate(stream);
            expect(await stream.closed).toBe(1008);
            expect(stream.messages).toEqual([]);
            await vi.waitFor(() => expect(fake.open).toBe(0));
            expect((await phone.api('realtime/ticket', { id })).status).toBe(404);
            fake.silent = false;
        }

        // An engine that stops answering is a failure, not a client violation.
        ({ id, stream } = await talk(phone));
        fake.silent = true;
        stream.send({ seq: 0, pcm: pcmFrame(0) });
        expect(await stream.closed).toBe(1011);
        expect(trace).toHaveBeenLastCalledWith('timeout', id, expect.any(Number), undefined);
        fake.silent = false;

        // Revoking the device closes its socket and engine lane at once.
        ({ id, stream } = await talk(phone));
        stream.send({ seq: 0, pcm: pcmFrame(0) });
        await vi.waitFor(() => expect(stream.messages).toHaveLength(1));
        revokeGatewayDevice(home, phone.deviceId);
        expect(await stream.closed).toBe(1008);
        await vi.waitFor(() => expect(fake.open).toBe(0));
        expect((await phone.api('realtime/status')).status).toBe(401);

        // Shutdown does the same for whoever holds the lane.
        ({ id, stream } = await talk(laptop));
        const stopping = gateway.stop();
        expect(await stream.closed).toBe(1001);
        await stopping;
        await vi.waitFor(() => expect(fake.open).toBe(0));
        expect(trace).toHaveBeenLastCalledWith('stop', id, expect.any(Number), undefined);
    });

    it('keeps serving lockstep HTTP frames to clients that never open a socket', async () => {
        const phone = await pair('Phone');
        const { json: started } = await phone.api('realtime/start', { consent: true });
        const id = started.id as string;
        for (let seq = 0; seq < 3; seq++) {
            const reply = await phone.api('realtime/frame', { id, seq, pcm: pcmFrame(seq) });
            expect(reply.status).toBe(200);
            expect(reply.json).toEqual({
                seq,
                pcm: pcmFrame(seq),
                ms: expect.any(Number),
                ...(seq === 0 ? { caption: CAPTION } : {})
            });
        }
        expect((await phone.api('realtime/stop', { id })).json).toEqual({ stopped: true });
        expect(fake.steps).toEqual([0, 1, 2]);
    });
});

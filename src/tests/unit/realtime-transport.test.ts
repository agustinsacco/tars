import { createServer } from 'node:http';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { RealtimeSessions } from '../../realtime/session.js';

it.skipIf(process.platform === 'win32')(
    'connects over a real owner-only Unix socket and fences playback on revocation',
    async () => {
        const home = mkdtempSync(join(tmpdir(), 'tars-rt-'));
        const dir = join(home, 'data/gateway/duplex');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const path = join(dir, 'engine.sock');
        const http = createServer((req, res) => {
            if (req.url !== '/duplex/v1/info') {
                res.writeHead(404).end();
                return;
            }
            res.setHeader('Content-Type', 'application/json');
            res.end(
                JSON.stringify({
                    contract: '0',
                    engine: 'test',
                    tenants: [{ name: 'haru', text: true, max_lanes: 1 }],
                    frame: { sample_rate: 24000, samples: 3200, format: 'f32le' },
                    ready: true
                })
            );
        });
        const server = new WebSocketServer({ server: http, path: '/duplex/v1/session' });
        const closed = new Promise<void>((resolve) =>
            server.on('connection', (socket) => {
                socket.once('close', () => resolve());
                socket.on('message', (bytes, binary) => {
                    if (!binary) {
                        if (JSON.parse(bytes.toString()).type === 'start')
                            socket.send(
                                JSON.stringify({ type: 'ready', text: true, input_rates: [24000] })
                            );
                        return;
                    }
                    if (!Buffer.isBuffer(bytes) || bytes.length !== 12804) {
                        socket.close();
                        return;
                    }
                    const head = Buffer.alloc(9);
                    head[4] = 1;
                    bytes.copy(head, 0, 0, 4);
                    socket.send(Buffer.concat([head, bytes.subarray(4)]));
                });
            })
        );
        const events: string[] = [];
        const sessions = new RealtimeSessions(
            home,
            (device) => (event) => events.push(`${device}:${event}`)
        );
        const call = (action: string, body?: unknown) =>
            sessions.handle(body ? 'POST' : 'GET', '/v2/realtime/' + action, body, {
                deviceId: 'phone',
                signal: AbortSignal.timeout(4000)
            });
        try {
            http.listen(path);
            await once(http, 'listening');
            chmodSync(path, 0o666);
            expect(await call('status')).toMatchObject({ available: false });
            chmodSync(path, 0o600);
            expect(await call('status')).toMatchObject({ available: true });
            const { id } = (await call('start', { consent: true })) as { id: string };
            const pcm = Buffer.alloc(6400, 5).toString('base64');
            expect(await call('frame', { id, pcm, seq: 0 })).toMatchObject({ seq: 0, pcm });
            sessions.stop('phone');
            await closed;
            expect(events).toEqual(['phone:start', 'phone:frame', 'phone:stop']);
            await expect(call('frame', { id, pcm, seq: 1 })).rejects.toMatchObject({ status: 404 });
        } finally {
            sessions.stop();
            for (const client of server.clients) client.terminate();
            server.close();
            http.close();
            rmSync(home, { recursive: true, force: true });
        }
    }
);

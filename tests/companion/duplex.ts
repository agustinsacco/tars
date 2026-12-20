import { once } from 'node:events';
import { chmodSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { expect, type Page } from 'playwright/test';

/** Only the model is simulated. The browser, authenticated gateway, session, codec and
 * owner-only model socket are real. No downloads, live models or microphone permissions. */
export async function simulatedHaru(home: string) {
    const dir = join(home, 'data', 'gateway', 'duplex');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, 'engine.sock');
    const server = createServer((req, res) => {
        if (req.url !== '/duplex/v1/info') {
            res.writeHead(404).end();
            return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(
            JSON.stringify({
                contract: '0',
                engine: 'journey',
                frame: { sample_rate: 24000, samples: 3200, format: 'f32le' },
                tenants: [{ name: 'haru', text: true, max_lanes: 1 }],
                ready: true
            })
        );
    });
    const ws = new WebSocketServer({ server, path: '/duplex/v1/session' });
    let frames = 0;
    ws.on('connection', (socket) => {
        socket.on('message', (bytes, binary) => {
            if (!binary) {
                if (JSON.parse(bytes.toString()).type === 'start')
                    socket.send(
                        JSON.stringify({ type: 'ready', text: true, input_rates: [24000] })
                    );
                return;
            }
            if (
                !Buffer.isBuffer(bytes) ||
                bytes.length !== 12804 ||
                bytes.readUInt32LE() !== frames
            ) {
                socket.close();
                return;
            }
            const caption = Buffer.from(frames === 0 ? 'Synthetic voice check' : '');
            const header = Buffer.alloc(9);
            header.writeUInt32LE(frames++);
            header[4] = caption.length ? 3 : 1;
            header.writeUInt32LE(caption.length, 5);
            const response = Buffer.concat([header, caption, bytes.subarray(4)]);
            setTimeout(() => {
                if (socket.readyState === 1) socket.send(response);
            }, 65);
        });
    });
    server.listen(path);
    await once(server, 'listening');
    chmodSync(path, 0o600);
    return {
        frames: () => frames,
        connected: () => ws.clients.size,
        close() {
            for (const socket of ws.clients) socket.terminate();
            ws.close();
            server.close();
        }
    };
}

export async function exerciseDuplex(
    phone: Page,
    engine: Awaited<ReturnType<typeof simulatedHaru>>
) {
    await phone.evaluate(() => {
        // Feed a quiet oscillator to the capture worklet. Delay replies, never the outbound mic clock.
        const socket = window.WebSocket;
        window.WebSocket = class extends socket {
            override set onmessage(fn: ((this: WebSocket, e: MessageEvent) => unknown) | null) {
                super.onmessage = fn ? (e) => setTimeout(() => fn.call(this, e), 285) : null;
            }
        };
        navigator.mediaDevices.getUserMedia = async () => {
            const audio = new AudioContext();
            const osc = audio.createOscillator();
            const gain = audio.createGain();
            gain.gain.value = 0.005;
            const output = audio.createMediaStreamDestination();
            osc.connect(gain).connect(output);
            osc.start();
            await audio.resume();
            return output.stream;
        };
    });
    const urls: string[] = [];
    phone.on('websocket', (ws) => urls.push(new URL(ws.url()).pathname + new URL(ws.url()).search));
    await phone.getByRole('button', { name: 'Start live audio', exact: true }).click();
    await expect.poll(engine.frames, { timeout: 9500 }).toBeGreaterThan(9);
    await expect(phone.getByText('Synthetic voice check', { exact: false }).first()).toBeVisible();
    expect(urls).toEqual(['/v2/realtime/socket']);
    await phone.evaluate(() => window.dispatchEvent(new Event('tars:interrupt')));
    await expect.poll(engine.connected).toBe(0);
    await phone.reload();
    await expect(phone.getByRole('textbox', { name: /^Message Tars$/i })).toBeVisible();
    expect(engine.connected()).toBe(0);
}

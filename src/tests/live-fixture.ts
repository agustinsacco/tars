import { once } from 'node:events';
import { chmodSync, mkdirSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { testPlanner } from '../companion/live-planner.js';
import { intelligence, intelligenceRequest, type Intelligence } from '../realtime/intelligence.js';

/** Voice with the main model turned off: the small model and the bounded reads answer alone. */
export async function smallModelOnly(home: string) {
    await saveIntelligence(home, { core: 'off' });
}

export async function saveIntelligence(home: string, change: Partial<Intelligence>) {
    const { signal } = new AbortController();
    const settings = { ...intelligence(home), preset: 'Custom', ...change };
    await intelligenceRequest(
        home,
        'POST',
        { action: 'save', settings, revision: 'default' },
        signal,
        testPlanner(home)
    );
}

/** Minimal line-protocol peer, using a real owner-only Unix socket. */
export class FakeEngine {
    readonly steps: number[] = [];
    readonly frames: { pcm: string; muted: boolean }[] = [];
    readonly requests: Record<string, unknown>[] = [];
    private clients = new Set<Socket>();
    lanes = 0;
    open = 0;
    busy = 0;
    mostBusy = 0;
    stepMs = 0;
    silent = false;
    response = (seq: number): unknown => ({
        speaking: false,
        ms: this.stepMs,
        ...(seq === 0 ? { final: 'spoken words never logged' } : {})
    });
    answer: unknown = { text: 'Synthetic reply', ms: 100 };
    route = 'chat';
    proposals?: unknown[];
    /** Text beside the calls of a native request, when the model answers instead of calling. */
    said = '';
    private server = createServer((socket) => {
        this.clients.add(socket);
        let started = false;
        socket.on('error', () => {});
        socket.once('close', () => {
            if (started) this.open--;
            this.clients.delete(socket);
        });
        const lines = createInterface({ input: socket });
        // The paired browser can stop while a delayed fixture frame is in flight.
        lines.on('error', (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') throw error;
        });
        lines.on('line', (line) => {
            const data = JSON.parse(line);
            this.requests.push(data);
            const send = (v: unknown) => {
                if (!socket.destroyed) socket.write(JSON.stringify(v) + '\n');
            };
            if (data.op === 'status') return send({ ready: true });
            if (data.op === 'infer')
                return send({
                    ...(data.format === 'native'
                        ? {
                              text: this.said,
                              calls: this.proposals ?? [{ name: this.route, args: {} }],
                              ms: 12
                          }
                        : { calls: [], ...(this.answer as object) }),
                    inputTokens: 64,
                    outputTokens: 8
                });
            if (data.op === 'route') return send({ route: this.route, ms: 13 });
            if (data.op === 'answer') return send(this.answer);
            if (data.op === 'start') {
                started = true;
                this.open++;
                this.lanes++;
                return send({ ready: true });
            }
            if (!started || data.op !== 'frame' || Buffer.from(data.pcm, 'base64').length !== 6400)
                return socket.destroy();
            const seq = this.steps.length;
            this.frames.push(data);
            this.steps.push(seq);
            this.mostBusy = Math.max(this.mostBusy, ++this.busy);
            if (this.silent) return;
            setTimeout(() => {
                this.busy--;
                send(this.response(seq));
            }, this.stepMs);
        });
    });
    async start(home: string) {
        const dir = join(home, 'data', 'gateway', 'live');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const socket = join(dir, 'agent.sock');
        this.server.listen(socket);
        await once(this.server, 'listening');
        chmodSync(socket, 0o600);
    }
    async stop() {
        for (const c of this.clients) c.destroy();
        await new Promise((resolve) => this.server.close(resolve));
    }
}

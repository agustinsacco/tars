import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { RelayServer, type RelayHandlers } from '../../relay/relay-server.js';
import { RelayClient } from '../../relay/relay-client.js';
import { RelayError, RelayLimits } from '../../relay/protocol.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});
function tempRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-'));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}
async function setup(execute: RelayHandlers['execute'] = async (op) => ({ echo: op.op })) {
    const root = tempRoot();
    const socketPath = path.join(root, 'run', 'relay', 'relay.sock');
    const warn = vi.fn();
    const handlers = { hello: vi.fn(() => ({ protocol: 1 })), execute: vi.fn(execute) };
    const server = new RelayServer(socketPath, handlers, warn);
    await server.start();
    cleanup.push(() => server.stop());
    const client = new RelayClient(socketPath);
    cleanup.push(() => client.close());
    return { root, socketPath, server, client, handlers, warn };
}
/** Sends raw bytes and collects every response line until the server ends the connection. */
function raw(socketPath: string, payload: string | Buffer): Promise<unknown[]> {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        let data = '';
        socket.on('data', (chunk) => (data += chunk.toString('utf8')));
        socket.on('error', reject);
        socket.on('close', () =>
            resolve(
                data
                    .split('\n')
                    .filter(Boolean)
                    .map((line) => JSON.parse(line) as unknown)
            )
        );
        socket.write(payload);
    });
}

describe('RelayServer', () => {
    it('serves a 0600 socket in a 0700 directory and round-trips requests', async () => {
        const { socketPath, client, handlers } = await setup();
        expect(fs.statSync(path.dirname(socketPath)).mode & 0o777).toBe(0o700);
        expect(fs.lstatSync(socketPath).mode & 0o777).toBe(0o600);
        const hello = await client.request({ op: 'hello' });
        expect(hello).toMatchObject({ ok: true, data: { protocol: 1 } });
        const threadId = randomUUID();
        const replies = await client.request({ op: 'replies', threadId });
        expect(replies).toMatchObject({ ok: true, data: { echo: 'replies' } });
        expect(handlers.execute).toHaveBeenCalledWith(
            expect.objectContaining({ op: 'replies', threadId, since: 0 }),
            expect.any(AbortSignal)
        );
    });
    it('maps RelayError to its code and hides other errors behind internal', async () => {
        const { client, warn } = await setup(async (op) => {
            if (op.op === 'cancel') throw new RelayError('not_cancelable', 'Already working');
            throw new Error('database path /secret leaked');
        });
        expect(await client.request({ op: 'cancel', messageId: randomUUID() })).toMatchObject({
            ok: false,
            code: 'not_cancelable',
            error: 'Already working'
        });
        const failed = await client.request({ op: 'history' });
        expect(failed).toMatchObject({ ok: false, code: 'internal' });
        expect(failed.error).not.toContain('/secret');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('/secret'));
    });
    it('answers bad JSON with bad_request and ends the connection', async () => {
        const { socketPath, handlers } = await setup();
        const responses = await raw(socketPath, '{nope\n{"also":"ignored"}\n');
        expect(responses).toEqual([
            { id: 'invalid', ok: false, code: 'bad_request', error: 'Request is not valid JSON' }
        ]);
        expect(handlers.execute).not.toHaveBeenCalled();
    });
    it('answers a schema failure with the request id and a short summary', async () => {
        const { socketPath } = await setup();
        const id = randomUUID();
        const [response] = (await raw(
            socketPath,
            JSON.stringify({ id, operation: { op: 'hello', extra: true } }) + '\n'
        )) as Array<Record<string, unknown>>;
        expect(response).toMatchObject({ id, ok: false, code: 'bad_request' });
        expect(String(response.error).length).toBeLessThanOrEqual(500);
        const [unknown] = (await raw(
            socketPath,
            '{"id":"x","operation":{"op":"drop"}}\n'
        )) as Array<Record<string, unknown>>;
        expect(unknown).toMatchObject({ id: 'x', code: 'bad_request' });
    });
    it('rejects an oversized frame with bad_request', async () => {
        const { socketPath, handlers } = await setup();
        const big = Buffer.alloc(RelayLimits.frameBytes + 10, 'a');
        const responses = await raw(socketPath, big);
        expect(responses).toEqual([
            { id: 'invalid', ok: false, code: 'bad_request', error: 'Request frame too large' }
        ]);
        const terminated = await raw(
            socketPath,
            Buffer.concat([Buffer.alloc(RelayLimits.frameBytes + 10, 'b'), Buffer.from('\n')])
        );
        expect(terminated).toHaveLength(1);
        expect(handlers.execute).not.toHaveBeenCalled();
    });
    it('replaces an oversized response with an internal error', async () => {
        const { client } = await setup(async () => ({ blob: 'x'.repeat(RelayLimits.frameBytes) }));
        expect(await client.request({ op: 'history' })).toMatchObject({
            ok: false,
            code: 'internal',
            error: 'Relay response too large'
        });
    });
    it('aborts a long-pending request when the peer disconnects', async () => {
        let signal: AbortSignal | undefined;
        const { client } = await setup(
            (_op, s) =>
                new Promise((_resolve, reject) => {
                    signal = s;
                    s.addEventListener('abort', () =>
                        reject(new RelayError('unavailable', 'gone'))
                    );
                })
        );
        const pending = client.request({ op: 'wait', threadId: randomUUID(), timeoutMs: 60_000 });
        await vi.waitFor(() => expect(signal).toBeDefined());
        client.close();
        await expect(pending).rejects.toMatchObject({ code: 'unavailable' });
        await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    });
    it('stop() aborts pending requests, answers them and resolves', async () => {
        const { client, server } = await setup(
            (_op, s) =>
                new Promise((_resolve, reject) =>
                    s.addEventListener('abort', () =>
                        reject(new RelayError('unavailable', 'Relay stopped'))
                    )
                )
        );
        const pending = client.request({ op: 'wait', threadId: randomUUID(), timeoutMs: 60_000 });
        await new Promise((resolve) => setTimeout(resolve, 50));
        await server.stop();
        expect(await pending).toMatchObject({ ok: false, code: 'unavailable' });
    });
    it('refuses to start beside a live server and replaces a stale socket', async () => {
        const { socketPath, server } = await setup();
        const second = new RelayServer(socketPath, {
            hello: () => ({}),
            execute: async () => ({})
        });
        await expect(second.start()).rejects.toThrow('already owns');
        await server.stop();
        // A crashed server leaves its socket file behind with nothing listening.
        spawnSync(process.execPath, [
            '-e',
            `require('net').createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, 'SIGKILL'))`
        ]);
        expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
        const replacement = new RelayServer(socketPath, {
            hello: () => ({ again: true }),
            execute: async () => ({})
        });
        cleanup.push(() => replacement.stop());
        await replacement.start();
        const client = new RelayClient(socketPath);
        cleanup.push(() => client.close());
        expect(await client.request({ op: 'hello' })).toMatchObject({ data: { again: true } });
    });
    it('refuses an unsafe socket directory or a non-socket at the path', async () => {
        const root = tempRoot();
        fs.mkdirSync(path.join(root, 'real'));
        fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
        const handlers = { hello: () => ({}), execute: async () => ({}) };
        await expect(
            new RelayServer(path.join(root, 'link', 'relay.sock'), handlers).start()
        ).rejects.toThrow('Unsafe relay socket directory');
        fs.writeFileSync(path.join(root, 'real', 'relay.sock'), '');
        await expect(
            new RelayServer(path.join(root, 'real', 'relay.sock'), handlers).start()
        ).rejects.toThrow('Unsafe relay socket path');
    });
});

describe('RelayClient', () => {
    it('reports a missing socket as unavailable', async () => {
        const root = tempRoot();
        const client = new RelayClient(path.join(root, 'missing.sock'));
        await expect(client.request({ op: 'hello' })).rejects.toMatchObject({
            code: 'unavailable',
            message: 'Relay socket is not running'
        });
        await expect(client.request({ op: 'hello' })).rejects.toBeInstanceOf(RelayError);
    });
    it('refuses a request frame larger than the cap', async () => {
        const { client } = await setup();
        await expect(
            client.request({
                op: 'replies',
                threadId: 'x'.repeat(RelayLimits.frameBytes)
            })
        ).rejects.toMatchObject({ code: 'bad_request' });
    });
});

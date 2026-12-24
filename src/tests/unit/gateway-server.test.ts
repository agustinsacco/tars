import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayServer, type GatewayServerOptions } from '../../gateway/gateway-server.js';
import { deviceLookup, hostProof, sha256Hex } from '../../gateway/gateway-secrets.js';
import { resolveStaticTarget, resolveWebRoot } from '../../gateway/gateway-static.js';
import { GatewayError, type GatewayHandle, type GatewayRun } from '../../gateway/gateway-types.js';
import { ApprovalError } from '../../harness/approvals.js';
import { TurnLog, type TurnSnapshot } from '../../harness/turn-log.js';
import {
    approvePairing,
    createPairingInvite,
    listPendingPairings,
    revokeGatewayDevice
} from '../../gateway/gateway-owner.js';

const homes: string[] = [];
const servers: GatewayServer[] = [];

interface Reply {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
    json: () => Record<string, unknown>;
}

interface RequestOptions {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    raw?: Buffer;
    token?: string;
}

function tempDir(prefix: string): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    homes.push(directory);
    return directory;
}

function send(port: number, target: string, options: RequestOptions = {}): Promise<Reply> {
    const headers: Record<string, string> = { host: `127.0.0.1:${port}`, ...options.headers };
    let payload: Buffer | undefined = options.raw;
    if (options.body !== undefined) {
        payload = Buffer.from(JSON.stringify(options.body));
        headers['content-type'] ??= 'application/json';
    }
    if (payload) headers['content-length'] = String(payload.length);
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    return new Promise((resolve, reject) => {
        const request = http.request(
            { host: '127.0.0.1', port, path: target, method: options.method ?? 'GET', headers },
            (response) => {
                const chunks: Buffer[] = [];
                response.on('data', (chunk: Buffer) => chunks.push(chunk));
                response.on('end', () => {
                    const body = Buffer.concat(chunks);
                    resolve({
                        status: response.statusCode ?? 0,
                        headers: response.headers,
                        body,
                        json: () => JSON.parse(body.toString('utf8')) as Record<string, unknown>
                    });
                });
            }
        );
        request.on('error', reject);
        request.end(payload);
    });
}

async function startGateway(overrides: Partial<GatewayServerOptions> = {}) {
    const home = tempDir('tars-gateway-server-');
    const run = vi.fn<GatewayRun>(async (text) => `echo: ${text}`);
    const handle = vi.fn<GatewayHandle>(async () => undefined);
    const server = new GatewayServer({
        home,
        run,
        handle,
        port: 0,
        webRoot: null,
        hostName: 'stark',
        ...overrides
    });
    servers.push(server);
    const { port } = await server.start();
    return { home, port, run, handle, server };
}

it('isolates provider callbacks, strips the query and never logs authorization failures', async () => {
    const log = vi.fn();
    const finish = vi
        .fn<(url: string) => Promise<void>>()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('sensitive-code'));
    const origin = 'https://demo.test:7820';
    const { port, handle } = await startGateway({
        log,
        allowedHosts: ['demo.test'],
        oauthReturn: { origin, finish }
    });
    const headers = { host: 'demo.test:7820', 'sec-fetch-site': 'cross-site' };
    const path = '/oauth-return?state=nonce&code=sensitive-code';
    for (const host of ['demo.test', 'demo.test:47615', '127.0.0.1'])
        expect((await send(port, path, { headers: { host } })).status).toBe(400);
    expect((await send(port, path, { headers, method: 'POST' })).status).toBe(400);
    expect(finish).not.toHaveBeenCalled();
    for (const result of ['complete', 'failed']) {
        const res = await send(port, path, { headers });
        expect(res.status).toBe(303);
        expect(res.headers.location).toBe('/oauth-result/' + result);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['referrer-policy']).toBe('no-referrer');
        const final = await send(port, res.headers.location!, { headers });
        expect(final.body.toString()).not.toContain('sensitive-code');
        expect(final.headers['content-security-policy']).toContain("default-src 'none'");
    }
    expect(finish).toHaveBeenCalledWith(origin + path);
    expect(JSON.stringify(log.mock.calls)).not.toContain('sensitive-code');
    expect(handle).not.toHaveBeenCalled();
});

async function pair(port: number, home: string, name = 'Pixel') {
    const { code } = createPairingInvite(home);
    const started = await send(port, '/v2/pair/start', {
        method: 'POST',
        body: { code, name }
    });
    expect(started.status).toBe(200);
    const { id, secret } = started.json() as { id: string; secret: string };
    const pending = await send(port, '/v2/pair/claim', { method: 'POST', body: { id, secret } });
    expect(pending.json()).toEqual({ pending: true });
    expect(listPendingPairings(home).map((pairing) => pairing.id)).toContain(id);
    approvePairing(home, id);
    const claimed = await send(port, '/v2/pair/claim', { method: 'POST', body: { id, secret } });
    expect(claimed.status).toBe(200);
    return claimed.json() as { token: string; deviceId: string };
}

async function waitForTurn(port: number, token: string, id: string, state: string) {
    await vi.waitFor(async () => {
        const reply = await send(port, `/v2/turns/${id}`, { token });
        expect(reply.json().state).toBe(state);
    });
    return (await send(port, `/v2/turns/${id}`, { token })).json();
}

afterEach(async () => {
    for (const server of servers.splice(0)) await server.stop();
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe('GatewayServer', () => {
    it('refuses to bind a non-loopback address', () => {
        expect(
            () =>
                new GatewayServer({
                    home: tempDir('tars-gateway-bind-'),
                    run: async () => '',
                    handle: async () => undefined,
                    bindAddress: '0.0.0.0' as '127.0.0.1'
                })
        ).toThrow(/loopback/);
    });

    it('answers hello without auth and with security headers', async () => {
        const { port } = await startGateway();
        const reply = await send(port, '/v2/hello');
        expect(reply.status).toBe(200);
        expect(reply.json()).toMatchObject({ version: 2, host: 'stark' });
        expect(reply.json().fingerprint).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){4}$/);
        expect(reply.headers['cache-control']).toBe('no-store');
        expect(reply.headers['x-content-type-options']).toBe('nosniff');
        expect(reply.headers['strict-transport-security']).toBeUndefined();
    });

    it('accepts only loopback or configured proxy host names', async () => {
        const { port } = await startGateway({ allowedHosts: ['Stark.tail.ts.net'] });
        const proxied = await send(port, '/v2/hello', {
            headers: { host: 'stark.tail.ts.net', 'x-forwarded-proto': 'https' }
        });
        expect(proxied.status).toBe(200);
        expect(proxied.headers['strict-transport-security']).toContain('max-age');
        const rebound = await send(port, '/v2/hello', { headers: { host: 'evil.example' } });
        expect(rebound.status).toBe(421);
        expect(rebound.json()).toEqual({ error: 'Unknown host' });
    });

    it('refuses cross-origin browser requests to the API', async () => {
        const { port } = await startGateway({ allowedHosts: ['stark.tail.ts.net'] });
        const crossSite = await send(port, '/v2/hello', {
            headers: { 'sec-fetch-site': 'cross-site' }
        });
        expect(crossSite.status).toBe(403);
        const foreign = await send(port, '/v2/hello', {
            headers: { origin: 'https://evil.example' }
        });
        expect(foreign.status).toBe(403);
        const plainHttpProxy = await send(port, '/v2/hello', {
            headers: { host: 'stark.tail.ts.net', origin: 'http://stark.tail.ts.net' }
        });
        expect(plainHttpProxy.status).toBe(403);
        const sameOrigin = await send(port, '/v2/hello', {
            headers: { host: 'stark.tail.ts.net', origin: 'https://stark.tail.ts.net' }
        });
        expect(sameOrigin.status).toBe(200);
    });

    it('enrolls a device only after owner approval and authenticates its token', async () => {
        const { port, home } = await startGateway();
        expect((await send(port, '/v2/history')).status).toBe(401);
        expect(
            (await send(port, '/v2/history', { token: 'tars_dev_' + 'x'.repeat(43) })).status
        ).toBe(401);
        const { token, deviceId } = await pair(port, home);
        const devices = await send(port, '/v2/devices', { token });
        expect(devices.json()).toEqual({
            devices: [expect.objectContaining({ id: deviceId, name: 'Pixel', current: true })]
        });
        expect((await send(port, `/v2/history?access_token=${token}`)).status).toBe(401);
    });

    it('proves to a paired phone that it is the same host, and to nobody else', async () => {
        // The phone checks the same values in HostProofTest.kt.
        const digest = sha256Hex('tars_dev_' + 'A'.repeat(43));
        const nonce = '0f'.repeat(32);
        expect(deviceLookup(digest)).toBe(
            'a6654c737d8366a10093d6228e81ba2c263d314524762b971f37e5b898cf5e1a'
        );
        expect(hostProof(digest, nonce)).toBe(
            '4fde0871d8cdc6c59ff1ecc6a834780afc96983e3d42475062744c7d3415228b'
        );

        const { port, home } = await startGateway();
        const { token, deviceId } = await pair(port, home);
        const ask = (device: string, value = nonce) =>
            send(port, '/v2/pair/proof', { method: 'POST', body: { device, nonce: value } });
        const known = deviceLookup(sha256Hex(token));
        const reply = await ask(known);
        expect(reply.status).toBe(200);
        expect(reply.json()).toEqual({ proof: hostProof(sha256Hex(token), nonce) });
        expect((await ask(deviceLookup(digest))).status).toBe(404);
        // Neither the stored digest nor the token is accepted as a lookup.
        expect((await ask(sha256Hex(token))).status).toBe(404);
        expect((await ask(token)).status).toBe(400);
        expect((await ask(known, 'short')).status).toBe(400);
        expect((await send(port, '/v2/pair/proof')).status).toBe(405);
        revokeGatewayDevice(home, deviceId);
        expect((await ask(known)).status).toBe(404);
        for (let attempt = 0; attempt < 60; attempt += 1) await ask(known);
        expect((await ask(known)).status).toBe(429);
    });

    it('rejects wrong pairing codes and burns the invite after repeated failures', async () => {
        const { port, home } = await startGateway();
        const { code } = createPairingInvite(home);
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const wrong = await send(port, '/v2/pair/start', {
                method: 'POST',
                body: { code: 'ZZZZ-ZZZZ', name: 'Attacker' }
            });
            expect(wrong.status).toBe(403);
        }
        const late = await send(port, '/v2/pair/start', {
            method: 'POST',
            body: { code, name: 'Owner' }
        });
        expect(late.status).toBe(403);
        expect(listPendingPairings(home)).toEqual([]);
    });

    it('rate-limits pairing starts', async () => {
        const { port } = await startGateway();
        const statuses: number[] = [];
        for (let attempt = 0; attempt < 11; attempt += 1)
            statuses.push(
                (
                    await send(port, '/v2/pair/start', {
                        method: 'POST',
                        body: { code: 'bad', name: 'x' }
                    })
                ).status
            );
        expect(statuses.at(-1)).toBe(429);
    });

    it('projects safe processing details onto the sender’s completed reply and history pages only', async () => {
        const { port, home } = await startGateway({
            run: async (_text, _signal, _private, _effect, _voice, live) => {
                live!.trace!('live_plan', 'private argument');
                live!.trace!('live_escalate');
                return 'Answer';
            }
        });
        const { token } = await pair(port, home);
        const other = await pair(port, home, 'Other');
        const id = 'turn-steps';
        await send(port, '/v2/turns', {
            method: 'POST',
            token,
            body: {
                id,
                text: 'Question',
                voice: { transcript: 'Question', instructions: '', live: true }
            }
        });
        const { provenance } = await waitForTurn(port, token, id, 'done');
        expect(provenance).toEqual({ route: 'gemma_escalation', elapsedMs: expect.any(Number) });
        const history = (await send(port, '/v2/history', { token })).json();
        expect(history.messages).toEqual([
            {
                id: `${id}.user`,
                role: 'user',
                text: 'Question',
                origin: 'voice',
                at: expect.any(String)
            },
            {
                id: `${id}.assistant`,
                role: 'assistant',
                text: 'Answer',
                at: expect.any(String),
                provenance
            }
        ]);
        const search = { method: 'POST', body: { query: 'answer' } };
        expect((await send(port, '/v2/history', { token, ...search })).json().messages).toEqual([
            expect.objectContaining({ provenance })
        ]);
        for (const options of [{}, search])
            expect(
                (
                    await send(port, '/v2/history', { token: other.token, ...options })
                ).body.toString()
            ).not.toContain('provenance');
    });

    it('runs turns with idempotent admission, history and cancellation', async () => {
        const { port, home, run } = await startGateway();
        const { token } = await pair(port, home);
        const admitted = await send(port, '/v2/turns', {
            method: 'POST',
            token,
            body: { id: 'turn-http-1', text: 'hello' }
        });
        expect(admitted.status).toBe(202);
        expect(admitted.json()).toEqual({ id: 'turn-http-1', state: 'queued' });
        const done = await waitForTurn(port, token, 'turn-http-1', 'done');
        expect(done).toEqual({ id: 'turn-http-1', state: 'done', text: 'echo: hello' });
        const retry = await send(port, '/v2/turns', {
            method: 'POST',
            token,
            body: { id: 'turn-http-1', text: 'hello' }
        });
        expect(retry.status).toBe(200);
        expect(retry.json()).toEqual({ id: 'turn-http-1', state: 'done' });
        const changed = await send(port, '/v2/turns', {
            method: 'POST',
            token,
            body: { id: 'turn-http-1', text: 'other' }
        });
        expect(changed.status).toBe(409);
        expect(run).toHaveBeenCalledTimes(1);
        const history = await send(port, '/v2/history', { token });
        expect(history.json().messages).toEqual([
            expect.objectContaining({ id: 'turn-http-1.user', role: 'user', text: 'hello' }),
            expect.objectContaining({ role: 'assistant', text: 'echo: hello' })
        ]);
        const cancelled = await send(port, '/v2/turns/turn-http-1/cancel', {
            method: 'POST',
            token
        });
        expect(cancelled.json().state).toBe('done');
        expect((await send(port, '/v2/turns/unknown-turn', { token })).status).toBe(404);
        expect((await send(port, '/v2/turns', { token })).status).toBe(405);
    });

    it('validates live voice strictly and returns settled tool cards in turns and history', async () => {
        const run = vi.fn<GatewayRun>(async (text, _signal, _private, _effect, _voice, live) => {
            live?.tool?.('calendar')('done', 'Found results');
            return `echo: ${text}`;
        });
        const { port, home } = await startGateway({ run });
        const { token } = await pair(port, home);
        const post = (body: unknown) => send(port, '/v2/turns', { method: 'POST', token, body });
        const voice = { transcript: 'hello', instructions: '', live: true };
        for (const body of [
            { id: 'turn-live-1', text: 'hello', voice: { ...voice, live: 'yes' } },
            { id: 'turn-live-1', text: 'hello', voice: { ...voice, extra: 1 } },
            { id: 'turn-live-1', text: 'hello', voice, private: true },
            { id: 'turn-live-1', text: 'hello', voice: { ...voice, instructions: 'Be brief' } }
        ])
            expect((await post(body)).status).toBe(400);
        expect(run).not.toHaveBeenCalled();
        expect((await post({ id: 'turn-live-1', text: 'hello', voice })).status).toBe(202);
        const done = await waitForTurn(port, token, 'turn-live-1', 'done');
        expect(run.mock.calls[0][4]).toEqual(voice);
        const card = {
            name: 'calendar',
            label: 'Calendar',
            state: 'done',
            elapsedMs: expect.any(Number),
            summary: 'Found results'
        };
        expect(done).toEqual({
            id: 'turn-live-1',
            state: 'done',
            text: 'echo: hello',
            speech: [{ text: 'echo: hello' }],
            tools: [card]
        });
        expect((await send(port, '/v2/history', { token })).json().messages).toEqual([
            expect.not.objectContaining({ tools: expect.anything() }),
            expect.objectContaining({ role: 'assistant', tools: [card] })
        ]);
        expect(
            (await post({ id: 'turn-live-1', text: 'hello', voice: { ...voice, live: false } }))
                .status
        ).toBe(409);
    });

    it('only expands the JSON limit for authenticated attachment turns', async () => {
        const { port, home, run, handle } = await startGateway();
        const { token } = await pair(port, home);
        const file = {
            name: 'excerpt.pdf',
            mime: 'text/plain',
            data: Buffer.alloc(65536, 65).toString('base64')
        };
        const body = { id: 'turn-document', text: 'Review this', attachments: [file] };
        const post = { method: 'POST', token, body };
        expect((await send(port, '/v2/turns', { ...post, token: undefined })).status).toBe(401);
        for (const target of [
            '/v2/settings',
            '/v2/history',
            '/v2/pair/start',
            '/v2/turns/id/cancel'
        ])
            expect((await send(port, target, post)).status).toBe(413);
        expect(
            (
                await send(port, '/v2/turns', {
                    ...post,
                    body: { ...body, attachments: undefined, padding: ' '.repeat(65536) }
                })
            ).status
        ).toBe(413);
        expect(
            (
                await send(port, '/v2/turns', {
                    method: 'POST',
                    token,
                    headers: {
                        'content-type': 'application/json',
                        'content-length': String(6 * 1024 * 1024 + 1)
                    }
                })
            ).status
        ).toBe(413);
        for (const attachments of [
            [],
            null,
            [null],
            [{ ...file, path: '/private' }],
            [{ ...file, data: 1 }]
        ])
            expect(
                (await send(port, '/v2/turns', { ...post, body: { ...body, attachments } })).status
            ).toBe(400);
        expect(
            (
                await send(port, '/v2/turns', {
                    ...post,
                    body: { ...body, voice: { transcript: body.text, instructions: '' } }
                })
            ).status
        ).toBe(400);
        expect(handle).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        expect((await send(port, '/v2/turns', post)).status).toBe(202);
        await waitForTurn(port, token, body.id, 'done');
        expect(run.mock.calls[0][5]?.attachments).toEqual([file]);
        expect((await send(port, '/v2/turns', post)).status).toBe(200);
        for (const changed of [
            { ...file, name: 'other.pdf' },
            { ...file, data: 'YQ==' }
        ])
            expect(
                (
                    await send(port, '/v2/turns', {
                        ...post,
                        body: { ...body, attachments: [changed] }
                    })
                ).status
            ).toBe(409);
        expect(run).toHaveBeenCalledOnce();
        const history = (await send(port, '/v2/history', { token })).json();
        expect(history.messages).toEqual([
            expect.objectContaining({
                text: body.text,
                files: [{ name: file.name, mime: file.mime }]
            }),
            {
                id: `${body.id}.assistant`,
                role: 'assistant',
                text: `echo: ${body.text}`,
                at: expect.any(String)
            }
        ]);
        expect(
            (await send(port, '/v2/history', { method: 'POST', token, body: {} })).json()
        ).toEqual({ ...history, more: false });
    });

    it('pages literal history matches by exclusive message id in ascending sequence', async () => {
        const now = Date.now();
        const { port, home } = await startGateway({ now: () => now });
        const { token } = await pair(port, home);
        for (let index = 0; index < 28; index++) {
            const body = {
                id: `turn-page-${index}`,
                text: index === 26 ? 'RésuméXX' : 'RÉSUMÉ%_',
                private: index === 27
            };
            expect((await send(port, '/v2/turns', { token, method: 'POST', body })).status).toBe(
                202
            );
        }
        await waitForTurn(port, token, 'turn-page-27', 'done');
        const search = (body: unknown) =>
            send(port, '/v2/history', { method: 'POST', token, body });
        expect((await send(port, '/v2/history', { method: 'POST', body: {} })).status).toBe(401);
        expect((await search({ before: 42 })).status).toBe(400);
        expect((await search({ query: [] })).status).toBe(400);
        expect((await search({ query: 'a'.repeat(201) })).status).toBe(400);
        const query = 'résumé%_';
        const first = (await search({ query })).json();
        expect(first.more).toBe(true);
        const messages = first.messages as Array<{ id: string }>;
        expect(messages).toHaveLength(50);
        expect(messages[0].id).toBe('turn-page-1.user');
        expect(messages.at(-1)?.id).toBe('turn-page-25.assistant');
        expect((await search({ query, before: messages[0].id })).json()).toEqual({
            more: false,
            messages: [
                expect.objectContaining({ id: 'turn-page-0.user' }),
                expect.objectContaining({ id: 'turn-page-0.assistant' })
            ]
        });
        expect((await search({ before: 'unknown-turn.user' })).json()).toEqual({
            messages: [],
            more: false
        });
        const window = (await send(port, '/v2/history', { token })).json();
        expect(window.messages).toHaveLength(54);
        expect(window.more).toBe(false);
    });

    it('advertises older history only beyond a full window and keeps the cursor exclusive', async () => {
        const { port, home } = await startGateway();
        const { token } = await pair(port, home);
        const page = async () => (await send(port, '/v2/history', { token })).json();
        expect(await page()).toEqual({ messages: [], more: false });
        for (let index = 0; index <= 100; index++) {
            const id = 'turn-window-' + index;
            expect(
                (
                    await send(port, '/v2/turns', {
                        token,
                        method: 'POST',
                        body: { id, text: 'test' }
                    })
                ).status
            ).toBe(202);
            if (index === 99) {
                await waitForTurn(port, token, id, 'done');
                const full = await page();
                expect(full.messages).toHaveLength(200);
                expect(full.more).toBe(false);
            }
        }
        await waitForTurn(port, token, 'turn-window-100', 'done');
        const latest = await page();
        expect(latest.messages).toHaveLength(200);
        expect(latest.more).toBe(true);
        const before = (latest.messages as { id: string }[])[0].id;
        expect(before).toBe('turn-window-1.user');
        expect(
            (await send(port, '/v2/history', { token, method: 'POST', body: { before } })).json()
        ).toEqual({
            more: false,
            messages: [
                expect.objectContaining({ id: 'turn-window-0.user' }),
                expect.objectContaining({ id: 'turn-window-0.assistant' })
            ]
        });
    });

    it('streams every shared turn to every device, and never a private one', async () => {
        const turnLog = new TurnLog();
        const settle: Array<(reply: string) => void> = [];
        const run = vi.fn<GatewayRun>(() => new Promise((resolve) => settle.push(resolve)));
        const { port, home } = await startGateway({ run, turnLog });
        const phone = await pair(port, home, 'Phone');
        const laptop = await pair(port, home, 'Laptop');
        const events = async (body: unknown, token = laptop.token) =>
            (await send(port, '/v2/events', { method: 'POST', token, body })).json() as {
                epoch: string;
                seq: number;
                reset: boolean;
                turns: TurnSnapshot[];
            };
        const start = await events({ after: 0 });
        expect(start).toEqual({ epoch: turnLog.epoch, seq: 0, reset: true, turns: [] });

        const waiting = events({ after: 0, epoch: start.epoch, wait: true });
        await send(port, '/v2/turns', {
            method: 'POST',
            token: phone.token,
            body: { id: 'turn-shared', text: 'What is new?' }
        });
        const [turn] = (await waiting).turns;
        expect(turn).toMatchObject({ id: 'turn-shared', origin: 'app', from: 'Phone' });
        await vi.waitFor(() => expect(settle).toHaveLength(1));
        const live = run.mock.calls[0][5]!;
        live.update({ activity: 'Thinking…' });
        live.step!({ id: 'c1', name: 'web_search', label: 'Web search', state: 'running' });
        const { seq, turns } = await events({ after: turn.seq, epoch: start.epoch });
        expect(turns).toMatchObject([
            { state: 'running', activity: 'Thinking…', steps: [{ label: 'Web search' }] }
        ]);
        settle[0]('Nothing.');
        await waitForTurn(port, laptop.token, 'turn-shared', 'done');
        const done = await events({ after: seq, epoch: start.epoch });
        expect(done.turns).toMatchObject([{ state: 'done', reply: 'Nothing.' }]);
        expect(await events({ after: done.seq, epoch: start.epoch })).toMatchObject({
            reset: false,
            turns: []
        });
        // A number from before a restart is not trusted.
        expect(await events({ after: 900, epoch: 'e5f0d4a0-0000-4000-8000-000000000000' })).toEqual(
            expect.objectContaining({ reset: true })
        );

        await send(port, '/v2/turns', {
            method: 'POST',
            token: phone.token,
            body: { id: 'turn-secret', text: 'secret', private: true }
        });
        await vi.waitFor(() => expect(settle).toHaveLength(2));
        run.mock.calls[1][5]!.update({ delta: 'hidden' });
        settle[1]('hidden');
        await waitForTurn(port, phone.token, 'turn-secret', 'done');
        for (const { token } of [phone, laptop])
            expect(JSON.stringify(await events({ after: 0 }, token))).not.toMatch(/secret|hidden/);
        expect(
            (await send(port, '/v2/events', { method: 'POST', body: { after: 0 } })).status
        ).toBe(401);
    });

    it('ends a held event request when the device is revoked and bounds how many it may hold', async () => {
        const turnLog = new TurnLog();
        const { port, home } = await startGateway({ turnLog });
        const { token, deviceId } = await pair(port, home);
        const wait = () =>
            send(port, '/v2/events', {
                method: 'POST',
                token,
                body: { after: 0, epoch: turnLog.epoch, wait: true }
            });
        const held = Array.from({ length: 6 }, wait);
        await vi.waitFor(async () => expect((await wait()).status).toBe(429));
        revokeGatewayDevice(home, deviceId);
        for (const reply of held) expect((await reply).status).toBe(401);
    });

    it('puts turns from Discord in the app’s history, and lets the app stop them', async () => {
        const turnLog = new TurnLog();
        const { port, home, run } = await startGateway({ turnLog });
        const { token } = await pair(port, home);
        const cancel = vi.fn(() => handle.finish('cancelled', ''));
        const handle = turnLog.open({
            id: 'discord_1',
            origin: 'discord',
            text: 'From Discord',
            files: [{ name: 'a.png', mime: 'image/png' }],
            cancel
        });
        handle.start();
        handle.step({
            id: 'c0',
            name: 'bash',
            label: 'Shell',
            detail: 'sleep 9',
            state: 'running'
        });
        const answered = turnLog.open({ id: 'discord_2', origin: 'discord', text: 'Second' });
        answered.start();
        answered.step({ id: 'c1', name: 'bash', label: 'Shell', detail: 'date', state: 'done' });
        answered.finish('done', 'It is noon.');
        const relayed = turnLog.open({
            id: 'relay_turn_1',
            origin: 'relay',
            from: 'Agent on bee1',
            text: 'Status?'
        });
        relayed.finish('failed', 'TARS could not complete this turn.');
        const stopped = await send(port, '/v2/turns/discord_1/cancel', { method: 'POST', token });
        expect(cancel).toHaveBeenCalledOnce();
        expect(stopped.json()).toMatchObject({ state: 'cancelled' });
        const { messages } = (await send(port, '/v2/history', { token })).json() as {
            messages: Record<string, unknown>[];
        };
        expect(messages).toMatchObject([
            {
                role: 'user',
                text: 'From Discord',
                origin: 'discord',
                files: [{ name: 'a.png' }],
                outcome: 'cancelled',
                tools: [{ label: 'Shell', detail: 'sleep 9', state: 'cancelled' }]
            },
            { role: 'user', text: 'Second', origin: 'discord' },
            {
                role: 'assistant',
                text: 'It is noon.',
                tools: [{ label: 'Shell', detail: 'date', state: 'done' }]
            },
            { role: 'user', text: 'Status?', from: 'Agent on bee1', outcome: 'failed' }
        ]);
        expect(messages[1]).not.toHaveProperty('tools');
        expect(run).not.toHaveBeenCalled();
        const { devices } = (await send(port, '/v2/devices', { token })).json() as {
            devices: unknown[];
        };
        expect(devices).toHaveLength(1);
    });

    it('passes an approval to the harness once and reports one that is gone', async () => {
        const onApproval = vi.fn((_id: string, _decision: 'approve' | 'decline') => undefined);
        const { port, home } = await startGateway({ onApproval, turnLog: new TurnLog() });
        const { token } = await pair(port, home);
        const id = '3f0c9f43-9a55-4c1e-8c1f-0123456789ab';
        const decide = (body: unknown, target = id, auth: string | undefined = token) =>
            send(port, `/v2/approvals/${target}`, { method: 'POST', token: auth, body });
        expect((await decide({ decision: 'approve' }, id, '')).status).toBe(401);
        expect((await decide({ decision: 'yes' })).status).toBe(400);
        expect(onApproval).not.toHaveBeenCalled();
        const ok = await decide({ decision: 'approve' });
        expect(ok.json()).toEqual({ ok: true });
        expect(onApproval).toHaveBeenCalledExactlyOnceWith(id, 'approve');
        onApproval.mockImplementationOnce(() => {
            throw new ApprovalError('missing', 'That confirmation expired.');
        });
        expect((await decide({ decision: 'approve' })).status).toBe(410);
    });

    it('isolates private turns from history and other devices', async () => {
        const { port, home, run } = await startGateway();
        const phone = await pair(port, home, 'Phone');
        const laptop = await pair(port, home, 'Laptop');
        await send(port, '/v2/turns', {
            method: 'POST',
            token: phone.token,
            body: { id: 'turn-private-1', text: 'secret', private: true }
        });
        const done = await waitForTurn(port, phone.token, 'turn-private-1', 'done');
        expect(done.text).toBe('echo: secret');
        expect(run).toHaveBeenCalledWith(
            'secret',
            expect.any(AbortSignal),
            true,
            undefined,
            undefined,
            {
                turnId: 'turn-private-1',
                from: 'Phone',
                attachments: [],
                update: expect.any(Function)
            }
        );
        expect((await send(port, '/v2/turns/turn-private-1', { token: laptop.token })).status).toBe(
            404
        );
        expect((await send(port, '/v2/history', { token: phone.token })).json().messages).toEqual(
            []
        );
    });

    it('revokes devices over the API and from the owner CLI, fencing in-flight work', async () => {
        let release: (() => void) | undefined;
        const handle = vi.fn<GatewayHandle>(
            (_method, _path, _body, context) =>
                new Promise((resolve) => {
                    release = () => resolve({ ok: true });
                    context.signal.addEventListener('abort', () => resolve({ late: true }));
                })
        );
        const { port, home } = await startGateway({ handle });
        const phone = await pair(port, home, 'Phone');
        const laptop = await pair(port, home, 'Laptop');
        const inflight = send(port, '/v2/settings', { token: phone.token });
        await vi.waitFor(() => expect(handle).toHaveBeenCalled());
        expect(revokeGatewayDevice(home, phone.deviceId)).toBe(true);
        const fenced = await inflight;
        expect(fenced.status).toBe(401);
        expect((await send(port, '/v2/history', { token: phone.token })).status).toBe(401);
        release?.();
        const removed = await send(port, `/v2/devices/${laptop.deviceId}`, {
            method: 'DELETE',
            token: laptop.token
        });
        expect(removed.json()).toEqual({ id: laptop.deviceId, revoked: true });
        expect((await send(port, '/v2/devices', { token: laptop.token })).status).toBe(401);
    });

    it('cancels a running turn when its device is revoked', async () => {
        const run = vi.fn<GatewayRun>(
            (_text, signal) =>
                new Promise((_resolve, reject) =>
                    signal.addEventListener('abort', () => reject(signal.reason))
                )
        );
        const { port, home } = await startGateway({ run });
        const phone = await pair(port, home, 'Phone');
        const laptop = await pair(port, home, 'Laptop');
        await send(port, '/v2/turns', {
            method: 'POST',
            token: phone.token,
            body: { id: 'turn-revoked', text: 'work' }
        });
        await vi.waitFor(() => expect(run).toHaveBeenCalled());
        run.mock.calls[0][5]!.update({ delta: 'in progress', activity: 'Reading' });
        expect(
            (await send(port, '/v2/turns/turn-revoked', { token: phone.token })).json()
        ).toMatchObject({ partial: 'in progress', activity: 'Reading' });
        // Every surface of the owner follows the same turn.
        expect(
            (await send(port, '/v2/turns/turn-revoked', { token: laptop.token })).json()
        ).toMatchObject({ partial: 'in progress', activity: 'Reading' });
        await send(port, `/v2/devices/${phone.deviceId}`, {
            method: 'DELETE',
            token: laptop.token
        });
        await waitForTurn(port, laptop.token, 'turn-revoked', 'cancelled');
    });

    it('delegates other endpoints with JSON and raw WAV bodies', async () => {
        const wav = Buffer.from('RIFF....WAVEfmt fake audio');
        const handle = vi.fn<GatewayHandle>(async (method, pathname, body) => {
            if (pathname === '/v2/settings' && method === 'GET') return { name: 'Tars' };
            if (pathname === '/v2/settings' && method === 'PATCH') return { echoed: body };
            if (pathname === '/v2/voice/transcribe')
                return { text: Buffer.isBuffer(body) ? `bytes:${body.length}` : 'not a buffer' };
            if (pathname === '/v2/voice/speak') return wav;
            if (pathname === '/v2/memory/bad') throw new Error('revision is required');
            if (pathname === '/v2/memory/conflict') throw new GatewayError(409, 'Revision changed');
            if (pathname === '/v2/boom') throw 'not an error';
            return undefined;
        });
        const { port, home } = await startGateway({ handle });
        const { token, deviceId } = await pair(port, home);
        const settings = await send(port, '/v2/settings?ignored=1', { token });
        expect(settings.json()).toEqual({ name: 'Tars' });
        expect(handle).toHaveBeenCalledWith('GET', '/v2/settings', undefined, {
            deviceId,
            signal: expect.any(AbortSignal)
        });
        const patched = await send(port, '/v2/settings', {
            method: 'PATCH',
            token,
            body: { quiet: true }
        });
        expect(patched.json()).toEqual({ echoed: { quiet: true } });
        const transcribed = await send(port, '/v2/voice/transcribe', {
            method: 'POST',
            token,
            raw: wav,
            headers: { 'content-type': 'audio/wav' }
        });
        expect(transcribed.json()).toEqual({ text: `bytes:${wav.length}` });
        const spoken = await send(port, '/v2/voice/speak', {
            method: 'POST',
            token,
            body: { text: 'hi' }
        });
        expect(spoken.headers['content-type']).toBe('audio/wav');
        expect(spoken.body.equals(wav)).toBe(true);
        expect((await send(port, '/v2/memory/bad', { token })).json()).toEqual({
            error: 'revision is required'
        });
        expect((await send(port, '/v2/memory/conflict', { token })).status).toBe(409);
        const boom = await send(port, '/v2/boom', { token });
        expect(boom.status).toBe(500);
        expect(boom.json()).toEqual({ error: 'Internal error' });
        expect((await send(port, '/v2/nothing', { token })).status).toBe(404);
    });

    it('enforces body types and sizes', async () => {
        const handle = vi.fn<GatewayHandle>(async () => ({ ok: true }));
        const { port, home } = await startGateway({ handle, maxAudioBytes: 16 });
        const { token } = await pair(port, home);
        const form = await send(port, '/v2/settings', {
            method: 'POST',
            token,
            raw: Buffer.from('a=1'),
            headers: { 'content-type': 'application/x-www-form-urlencoded' }
        });
        expect(form.status).toBe(415);
        const badJson = await send(port, '/v2/settings', {
            method: 'POST',
            token,
            raw: Buffer.from('{'),
            headers: { 'content-type': 'application/json' }
        });
        expect(badJson.status).toBe(400);
        const big = await send(port, '/v2/voice/transcribe', {
            method: 'POST',
            token,
            raw: Buffer.alloc(17),
            headers: { 'content-type': 'audio/wav' }
        });
        expect(big.status).toBe(413);
        const unauthUpload = await send(port, '/v2/voice/transcribe', {
            method: 'POST',
            raw: Buffer.alloc(8),
            headers: { 'content-type': 'audio/wav' }
        });
        expect(unauthUpload.status).toBe(401);
        expect(handle).not.toHaveBeenCalled();
    });

    it('serves the web bundle with SPA fallback and safe paths', async () => {
        const webRoot = tempDir('tars-gateway-web-');
        fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><p>app</p>');
        fs.mkdirSync(path.join(webRoot, 'assets'));
        fs.writeFileSync(path.join(webRoot, 'assets', 'app-123.js'), 'console.log(1)');
        fs.writeFileSync(path.join(webRoot, '.env'), 'SECRET=1');
        const outside = tempDir('tars-gateway-outside-');
        fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
        fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(webRoot, 'leak.txt'));
        const { port } = await startGateway({ webRoot });
        const index = await send(port, '/');
        expect(index.status).toBe(200);
        expect(index.headers['content-type']).toContain('text/html');
        expect(index.headers['content-security-policy']).toContain("frame-ancestors 'none'");
        expect(index.headers['cache-control']).toBe('no-cache');
        const asset = await send(port, '/assets/app-123.js');
        expect(asset.headers['cache-control']).toContain('immutable');
        expect((await send(port, '/calendar/week')).body.toString()).toContain('app');
        expect((await send(port, '/.env')).status).toBe(404);
        expect((await send(port, '/leak.txt')).status).toBe(404);
        expect((await send(port, '/missing.js')).status).toBe(404);
        expect((await send(port, '/%2e%2e%2fsecret.txt')).status).toBe(400);
        expect((await send(port, '/', { method: 'POST' })).status).toBe(405);
        expect(resolveStaticTarget(webRoot, '/../../etc/passwd').kind).not.toBe('file');
    });

    it('shows an explicit unavailable page when the web bundle is missing', async () => {
        const { port } = await startGateway({ webRoot: null });
        const reply = await send(port, '/');
        expect(reply.status).toBe(503);
        expect(reply.body.toString()).toContain('not installed');
    });

    it('finds packaged dist/web before the source checkout bundle', () => {
        const root = tempDir('tars-gateway-layout-');
        const moduleUrl = pathToFileURL(
            path.join(root, 'dist', 'gateway', 'gateway-static.js')
        ).href;
        expect(resolveWebRoot(moduleUrl)).toBeNull();
        fs.mkdirSync(path.join(root, 'apps', 'web', 'dist'), { recursive: true });
        fs.writeFileSync(path.join(root, 'apps', 'web', 'dist', 'index.html'), '');
        expect(resolveWebRoot(pathToFileURL(path.join(root, 'src', 'gateway', 'x.js')).href)).toBe(
            fs.realpathSync(path.join(root, 'apps', 'web', 'dist'))
        );
        fs.mkdirSync(path.join(root, 'dist', 'web'), { recursive: true });
        fs.writeFileSync(path.join(root, 'dist', 'web', 'index.html'), '');
        expect(resolveWebRoot(moduleUrl)).toBe(fs.realpathSync(path.join(root, 'dist', 'web')));
    });

    it('fails running turns on stop and does not replay them on the next start', async () => {
        const run = vi.fn<GatewayRun>(
            (_text, signal) =>
                new Promise((_resolve, reject) =>
                    signal.addEventListener('abort', () => reject(signal.reason))
                )
        );
        const first = await startGateway({ run });
        const { token } = await pair(first.port, first.home);
        await send(first.port, '/v2/turns', {
            method: 'POST',
            token,
            body: { id: 'turn-shutdown', text: 'x' }
        });
        await vi.waitFor(() => expect(run).toHaveBeenCalled());
        await first.server.stop();
        const secondRun = vi.fn<GatewayRun>(async () => 'again');
        const second = new GatewayServer({
            home: first.home,
            run: secondRun,
            handle: async () => undefined,
            port: 0,
            webRoot: null
        });
        servers.push(second);
        const { port } = await second.start();
        const turn = (await send(port, '/v2/turns/turn-shutdown', { token })).json();
        expect(turn).toMatchObject({
            state: 'failed',
            text: expect.stringContaining('not retried')
        });
        expect(secondRun).not.toHaveBeenCalled();
    });
});

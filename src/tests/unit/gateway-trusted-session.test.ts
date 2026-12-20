import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayServer } from '../../gateway/gateway-server.js';
import { GatewayStore, gatewayDatabasePath } from '../../gateway/gateway-store.js';
import { revokeGatewayDevice } from '../../gateway/gateway-owner.js';
import { createDeviceToken, sha256Hex } from '../../gateway/gateway-secrets.js';

const host = 'stark.example.test';
const origin = `https://${host}`;
const enroll = { origin, 'x-tars-trusted': 'enroll' };
const handle = vi.fn(async () => ({ ok: true }));
let home: string;
let store: GatewayStore;
let server: GatewayServer;
let now: number;
async function start() {
    server = new GatewayServer({
        home,
        port: 0,
        webRoot: null,
        allowedHosts: [host, 'alias.example.test'],
        run: async () => '',
        handle,
        now: () => now
    });
    await server.start();
}

beforeEach(async () => {
    now = Date.now();
    handle.mockClear();
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-trusted-'));
    store = new GatewayStore(gatewayDatabasePath(home), { now: () => now });
    await start();
});
afterEach(async () => {
    await server.stop();
    store.close();
    fs.rmSync(home, { recursive: true, force: true });
});

function send(
    target: string,
    method: string,
    headers: http.OutgoingHttpHeaders = {},
    body?: unknown
) {
    return new Promise<{ status: number; cookie?: string; json: Record<string, string> }>(
        (resolve, reject) => {
            const request = http.request(
                {
                    host: '127.0.0.1',
                    port: server.port,
                    path: `/v2/${target}`,
                    method,
                    headers: { host, 'content-type': 'application/json', ...headers }
                },
                (response) => {
                    let text = '';
                    response.setEncoding('utf8');
                    response.on('data', (chunk) => (text += chunk));
                    response.on('end', () =>
                        resolve({
                            status: response.statusCode!,
                            cookie: response.headers['set-cookie']?.[0],
                            json: JSON.parse(text)
                        })
                    );
                }
            );
            request.on('error', reject);
            request.end(JSON.stringify(body));
        }
    );
}
function pending() {
    return store.startPairing(store.createInvite().code, 'Test browser')!;
}
async function trust() {
    const pairing = pending();
    store.decidePairing(pairing.id, 'approve');
    const issued = await send('pair/claim', 'POST', enroll, pairing);
    expect(issued.status).toBe(200);
    return { cookie: issued.cookie!.split(';')[0], 'x-tars-trusted': issued.json.deviceId };
}

describe('trusted web sessions', () => {
    it('requires explicit same-origin opt-in and approval, returning a cookie but no bearer', async () => {
        expect((await send('hello', 'GET')).json.trustedSessions).toBe(true);
        expect(
            (await send('hello', 'GET', { host: 'localhost' })).json.trustedSessions
        ).toBeUndefined();
        const pairing = pending();
        const waiting = await send('pair/claim', 'POST', enroll, pairing);
        expect(waiting.json).toEqual({ pending: true });
        expect(waiting.cookie).toBeUndefined();
        store.decidePairing(pairing.id, 'approve');
        for (const headers of [
            { 'x-tars-trusted': 'enroll' },
            { ...enroll, origin: 'null' },
            { ...enroll, origin: `http://${host}` },
            { ...enroll, origin: 'https://localhost', host: 'localhost' },
            { ...enroll, origin: 'https://evil.example.test' },
            { ...enroll, 'sec-fetch-site': 'same-site' },
            { ...enroll, 'x-forwarded-proto': 'http' }
        ]) {
            const denied = await send('pair/claim', 'POST', headers, pairing);
            expect(denied.status).toBe(403);
            expect(denied.cookie).toBeUndefined();
        }
        const issued = await send('pair/claim', 'POST', enroll, pairing);
        expect(issued.json).toEqual({ trusted: true, deviceId: expect.stringMatching(/^dev_/) });
        expect(issued.cookie).toMatch(
            /^__Host-tars=[a-zA-Z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000$/
        );
        expect((await send('pair/claim', 'POST', {}, pairing)).status).toBe(409);
        const secret = issued.cookie!.split(';')[0].split('=')[1];
        for (const suffix of ['', '-wal']) {
            const file = gatewayDatabasePath(home) + suffix;
            if (fs.existsSync(file)) expect(fs.readFileSync(file).includes(secret)).toBe(false);
        }
    });

    it('isolates credentials and rejects ambient, ambiguous, cross-site and wrong-origin requests', async () => {
        const trusted = await trust();
        const { cookie } = trusted;
        const deviceId = trusted['x-tars-trusted'];
        const pairing = pending();
        store.decidePairing(pairing.id, 'approve');
        const bearer = await send('pair/claim', 'POST', { cookie }, pairing);
        expect(bearer.cookie).toBeUndefined();
        expect(bearer.json.token).toMatch(/^tars_dev_/);
        expect((await send('session', 'GET', trusted)).json).toEqual({ deviceId });
        for (const headers of [
            { cookie },
            { ...trusted, cookie: `${cookie}; ${cookie}` },
            { ...trusted, authorization: 'Bearer invalid' },
            { ...trusted, host: 'alias.example.test' },
            { ...trusted, host: `${host}:9000` },
            { ...trusted, 'x-tars-trusted': bearer.json.deviceId },
            { 'x-tars-trusted': bearer.json.deviceId, cookie: `__Host-tars=${bearer.json.token}` },
            { authorization: `Bearer ${cookie.split('=')[1]}` }
        ])
            expect((await send('history', 'GET', headers)).status).toBe(401);
        const authorization = `Bearer ${bearer.json.token}`;
        const devices = await send('devices', 'GET', { ...trusted, authorization });
        expect(devices.json.devices).toContainEqual(
            expect.objectContaining({ id: bearer.json.deviceId, current: true })
        );
        for (const headers of [
            trusted,
            { ...trusted, origin: 'null' },
            { ...trusted, origin: `https://${host}:9999` },
            { ...trusted, origin, 'sec-fetch-site': 'cross-site' }
        ])
            expect((await send('settings', 'PATCH', headers, {})).status).toBe(403);
        expect(handle).not.toHaveBeenCalled();
        expect((await send('settings', 'PATCH', { ...trusted, origin }, {})).status).toBe(200);
        expect(handle).toHaveBeenCalledOnce();
        expect((await send('settings', 'PATCH', { authorization }, {})).status).toBe(200);
    });

    it('survives restart, but expires at an absolute 30 days even after use', async () => {
        const trusted = await trust();
        await server.stop();
        await start();
        now += 30 * 86400000 - 1;
        expect((await send('history', 'GET', trusted)).status).toBe(200);
        now += 1;
        expect((await send('history', 'GET', trusted)).status).toBe(401);
        expect(store.listDevices()).toEqual([]);
        expect(store.isDeviceActive(trusted['x-tars-trusted'])).toBe(false);
    });

    it('blocks owner-revoked devices and clears the cookie on self-revocation only', async () => {
        const trusted = await trust();
        const other = await trust();
        expect(revokeGatewayDevice(home, other['x-tars-trusted'])).toBe(true);
        expect((await send('session', 'GET', other)).status).toBe(401);
        const third = await trust();
        const removed = await send(`devices/${third['x-tars-trusted']}`, 'DELETE', {
            ...trusted,
            origin
        });
        expect(removed.status).toBe(200);
        expect(removed.cookie).toBeUndefined();
        expect((await send('session', 'GET', third)).status).toBe(401);
        const target = `devices/${trusted['x-tars-trusted']}`;
        expect((await send(target, 'DELETE', trusted)).status).toBe(403);
        const logout = await send(target, 'DELETE', { ...trusted, origin });
        expect(logout.status).toBe(200);
        expect(logout.cookie).toMatch(/^__Host-tars=; .*Max-Age=0$/);
        expect((await send('session', 'GET', trusted)).status).toBe(401);
        expect(store.listDevices()).toEqual([]);
    });

    it('retains existing bearer devices when opening a v1 database', () => {
        const file = path.join(home, 'v1.sqlite');
        const db = new DatabaseSync(file);
        const token = createDeviceToken();
        db.exec(
            'CREATE TABLE devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER); PRAGMA user_version=1;'
        );
        db.prepare("INSERT INTO devices VALUES ('old', 'Legacy', ?, 0, NULL, NULL)").run(
            sha256Hex(token)
        );
        db.close();
        const migrated = new GatewayStore(file);
        try {
            expect(migrated.authenticate(token)?.id).toBe('old');
            expect(migrated.authenticate(token, host)).toBeNull();
        } finally {
            migrated.close();
        }
    });
});

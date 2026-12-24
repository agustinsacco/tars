import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { liveReply } from '../../../companion/live-turn.js';
import { smallModelOnly } from '../../live-fixture.js';
import { configure } from '../../../companion/preferences.js';
import { runConnectorCli } from '../../../connectors/cli.js';
import { createConnectors, type ConnectorProvider } from '../../../connectors/index.js';
import {
    finishOAuthReturn,
    handleAccountManagement,
    startOAuth
} from '../../../connectors/management.js';
import { ConnectionStore } from '../../../connectors/store.js';

const origin = 'https://companion.example.test';
const redirectUri = `${origin}/oauth-return`;
const email = 'owner@example.test';
const clientSecret = 'fake-web-secret';
const googleMail = 'https://www.googleapis.com/auth/gmail.metadata';
const googleCalendar =
    'https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events.readonly';
const msScope = 'User.Read Calendars.ReadBasic';
const fetcher = vi.fn<typeof fetch>();
let home: string;
let store: ConnectionStore;

beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'tars-accounts-'));
    configure(home, { origin, enabled: true, port: 8282 });
    store = new ConnectionStore(home);
    await store.register('google', {
        clientId: 'example.apps.googleusercontent.com',
        clientSecret,
        redirectUri
    });
    await store.register('microsoft', {
        clientId: '42424242-4242-4242-8242-424242424242',
        clientSecret,
        redirectUri
    });
    vi.stubGlobal(
        'fetch',
        fetcher.mockReset().mockRejectedValue(new Error('Unexpected provider request'))
    );
});

afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await fs.rm(home, { recursive: true, force: true });
});

function post(action: string, body: unknown) {
    return handleAccountManagement(home, 'POST', `/v2/accounts/${action}`, body);
}
function status() {
    return handleAccountManagement(home, 'GET', '/v2/accounts/status', undefined);
}
async function begin(provider: ConnectorProvider = 'google', accountId?: string) {
    const result = await post('start', {
        provider,
        operations: [provider === 'google' ? 'mail' : 'calendar'],
        email,
        accountId
    });
    if (!result || !('url' in result)) throw new Error('Expected sign-in URL');
    const url = new URL(result.url);
    const state = url.searchParams.get('state')!;
    return { ...result, url, state, callback: `${redirectUri}?state=${state}&code=synthetic-code` };
}

function tokens(scope: string) {
    return Response.json({
        access_token: 'fake-access',
        refresh_token: 'fake-refresh',
        expires_in: 3600,
        token_type: 'Bearer',
        scope
    });
}
function providerResponses(scope: string, account = email) {
    fetcher.mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/token')) return tokens(scope);
        if (url.pathname === '/calendar/v3/users/me/calendarList/primary')
            return Response.json({ id: account });
        if (url.pathname === '/calendar/v3/calendars/owner%40example.test/events')
            return Response.json({ timeZone: 'UTC', items: [] });
        if (url.pathname === '/gmail/v1/users/me/profile')
            return Response.json({ emailAddress: account });
        if (url.pathname === '/gmail/v1/users/owner%40example.test/messages')
            return Response.json({ messages: [{ id: '1234' }] });
        if (url.pathname === '/gmail/v1/users/owner%40example.test/messages/1234')
            return Response.json({
                id: '1234',
                labelIds: ['INBOX', 'UNREAD'],
                internalDate: String(Date.now()),
                payload: {
                    headers: [
                        { name: 'From', value: 'sender@example.test' },
                        { name: 'Subject', value: 'Hello' }
                    ]
                }
            });
        if (url.pathname === '/v1.0/me')
            return Response.json({ mail: account, id: 'synthetic-profile' });
        if (url.pathname === '/v1.0/me/calendarView') return Response.json({ value: [] });
        throw new Error('Unexpected synthetic route');
    });
}

describe('account management', () => {
    it.each(['google', 'microsoft'] as const)(
        'binds %s authorization and PKCE to one owner-only flow, never exposing tokens',
        async (provider) => {
            const attempt = await begin(provider);
            const params = attempt.url.searchParams;
            const google = provider === 'google';
            expect(attempt.url.origin + attempt.url.pathname).toBe(
                google
                    ? 'https://accounts.google.com/o/oauth2/v2/auth'
                    : 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize'
            );
            expect(params.get('redirect_uri')).toBe(redirectUri);
            expect(params.get('scope')).toBe(google ? googleMail : `offline_access ${msScope}`);
            expect(params.get('code_challenge_method')).toBe('S256');
            expect(attempt.url.href).not.toMatch(/fake-web-secret|code_verifier|owner/);
            const pending = await status();
            expect(JSON.stringify(pending)).not.toContain(attempt.state);
            expect(JSON.stringify(pending)).not.toContain('owner');
            providerResponses(google ? googleMail : msScope);
            await expect(finishOAuthReturn(home, attempt.callback)).resolves.toBeUndefined();
            await expect(finishOAuthReturn(home, attempt.callback)).rejects.toThrow();
            const [tokenUrl, init] = fetcher.mock.calls[0];
            expect(String(tokenUrl)).toBe(
                google
                    ? 'https://oauth2.googleapis.com/token'
                    : 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token'
            );
            const grant = new URLSearchParams(String(init?.body));
            expect(grant.get('client_secret')).toBe(clientSecret);
            expect(grant.get('code')).toBe('synthetic-code');
            expect(grant.get('redirect_uri')).toBe(redirectUri);
            expect(
                createHash('sha256').update(grant.get('code_verifier')!).digest('base64url')
            ).toBe(params.get('code_challenge'));
            expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(
                1
            );
            for (const [input, init] of fetcher.mock.calls.slice(1)) {
                expect(new URL(String(input)).origin).toBe(
                    google ? 'https://gmail.googleapis.com' : 'https://graph.microsoft.com'
                );
                expect(init?.redirect).toBe('error');
                expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fake-access');
            }
            expect(await status()).toMatchObject({
                accounts: expect.arrayContaining([
                    expect.objectContaining({
                        provider,
                        status: 'ready',
                        accountId: attempt.attemptId,
                        accountLabel: 'o…@example.test'
                    })
                ])
            });
            expect(JSON.stringify(await status())).not.toMatch(
                /fake-|synthetic-|owner|clientId|verifier/
            );
            for (const suffix of ['client.secret', 'secret']) {
                expect(
                    (await fs.stat(path.join(home, 'connectors-v2', `${provider}.${suffix}.json`)))
                        .mode & 0o777
                ).toBe(0o600);
            }
            const refreshed = createConnectors(home, { now: () => Date.now() + 3600_000 });
            expect(await refreshed.check(provider)).toMatchObject({ status: 'ready' });
            const refresh = fetcher.mock.calls.find(([, init]) =>
                String(init?.body).includes('grant_type=refresh_token')
            );
            expect(String(refresh?.[1]?.body)).toContain(`client_secret=${clientSecret}`);
            expect(String(refresh?.[1]?.body)).toContain('refresh_token=fake-refresh');
            await post('disconnect', { provider, accountId: attempt.attemptId });
            expect(await store.read(provider)).toBeUndefined();
            expect(await store.client(provider)).toBeDefined();
        }
    );

    it('reads a bounded Gmail OAuth inbox with repeated labels and metadata only', async () => {
        const attempt = await begin();
        providerResponses(googleMail);
        await finishOAuthReturn(home, attempt.callback);
        fetcher.mockClear();
        const at = Date.now();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(at);
        const result = await createConnectors(home).readInbox({
            provider: 'google',
            accountId: attempt.attemptId,
            operation: 'mail',
            asOf: new Date(at).toISOString(),
            expiresAt: new Date(at + 60_000).toISOString(),
            limit: 1,
            unread: true,
            period: 'today'
        });
        expect(result).toMatchObject({ messages: [{ subject: 'Hello' }], complete: true });
        const requests = fetcher.mock.calls.map(([input, init]) => {
            expect(init?.method).toBe('GET');
            const url = new URL(String(input));
            expect(url.origin).toBe('https://gmail.googleapis.com');
            expect(url.searchParams.has('q')).toBe(false);
            return url;
        });
        const page = requests.find((u) => u.pathname.endsWith('/messages'))!.searchParams;
        expect(page.getAll('labelIds')).toEqual(['INBOX', 'UNREAD']);
        expect(page.get('maxResults')).toBe('1');
        const metadata = requests
            .filter((u) => u.pathname.endsWith('/1234'))
            .map((u) => u.searchParams);
        expect(metadata.map((q) => q.get('format'))).toEqual(['metadata', 'metadata']);
        expect(metadata[0].get('fields')).toBe('id,internalDate,labelIds');
        expect(metadata[1].getAll('metadataHeaders')).toEqual(['From', 'Subject']);
        expect(metadata[1].get('fields')).not.toMatch(/body|snippet/);
    });

    it('rejects invalid callback, replay, expiry and provider denial before token requests', async () => {
        const { callback, state } = await begin();
        for (const bad of [
            callback.replace('https:', 'http:'),
            callback.replace('companion.', 'other.'),
            callback.replace('oauth-return', 'alternate'),
            callback.replace(state, 'google.invalid'),
            callback.replace(state, 'google.' + 'a'.repeat(43)),
            callback + '&code=duplicate',
            callback + '&state=duplicate',
            callback + '#fragment'
        ]) {
            await expect(finishOAuthReturn(home, bad)).rejects.toThrow();
        }
        await expect(
            finishOAuthReturn(home, `${redirectUri}?state=${state}&error=access_denied`)
        ).rejects.toThrow();
        await expect(finishOAuthReturn(home, callback)).rejects.toThrow();
        expect(await store.pending('google')).toMatchObject({
            stage: 'failed',
            verifier: '',
            state: ''
        });
        const next = await begin();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(next.expiresAt);
        await expect(finishOAuthReturn(home, next.callback)).rejects.toThrow();
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('does not let a concurrent callback, cancellation or stale reconnect overwrite the connection', async () => {
        const attempt = await begin();
        let release!: (response: Response) => void;
        const hold = new Promise<Response>((resolve) => {
            release = resolve;
        });
        providerResponses(googleMail);
        fetcher.mockReturnValueOnce(hold);
        const pending = finishOAuthReturn(home, attempt.callback);
        await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
        await expect(finishOAuthReturn(home, attempt.callback)).rejects.toThrow();
        await post('cancel', { provider: 'google', attemptId: attempt.attemptId });
        release(tokens(googleMail));
        await expect(pending).rejects.toThrow();
        expect(await store.read('google')).toBeUndefined();
        const next = await begin();
        await finishOAuthReturn(home, next.callback);
        const reconnect = await begin('google', next.attemptId);
        await post('disconnect', { provider: 'google', accountId: next.attemptId });
        await expect(finishOAuthReturn(home, reconnect.callback)).rejects.toThrow();
        expect(await store.read('google')).toBeUndefined();
    });

    it('preserves the previous connection on identity mismatch and excessive or incomplete scopes', async () => {
        providerResponses(googleMail);
        const first = await begin();
        await finishOAuthReturn(home, first.callback);
        for (const [scope, identity] of [
            [googleMail, 'other@example.test'],
            [googleCalendar, email],
            [`${googleMail} https://www.googleapis.com/auth/gmail.send`, email]
        ]) {
            providerResponses(scope, identity);
            const retry = await begin('google', first.attemptId);
            await expect(finishOAuthReturn(home, retry.callback)).rejects.toThrow();
            expect((await store.read('google'))?.id).toBe(first.attemptId);
        }
    });

    it('reads Google REST calendar and metadata and allows independent local grants, including pause', async () => {
        const provider = 'google';
        const flow = await startOAuth(home, { provider, email, operations: ['calendar', 'mail'] });
        const url = new URL(flow.url);
        const scope = `${googleCalendar} ${googleMail}`;
        expect(url.searchParams.get('scope')).toBe(scope);
        providerResponses(scope);
        await finishOAuthReturn(
            home,
            `${redirectUri}?state=${url.searchParams.get('state')}&code=fake`
        );
        const read = {
            provider,
            operation: 'mail',
            accountId: flow.attemptId,
            fromAddress: 'sender@example.test',
            receivedAfter: new Date(Date.now() - 86400_000).toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString()
        } as const;
        const connectors = createConnectors(home);
        expect(await connectors.readMail(read)).toMatchObject({ messages: [{ subject: 'Hello' }] });
        const message = fetcher.mock.calls
            .map(([url]) => new URL(String(url)))
            .find((url) => url.pathname.endsWith('/messages/1234'))!;
        expect(message.searchParams.getAll('metadataHeaders')).toEqual(['From', 'Subject']);
        expect(message.searchParams.get('format')).toBe('metadata');
        await post('grants', { provider, accountId: flow.attemptId, operations: ['calendar'] });
        await expect(connectors.readMail(read)).rejects.toMatchObject({ status: 'revoked' });
        const current = (await store.read(provider))!;
        await expect(connectors.readMail({ ...read, accountId: current.id })).rejects.toMatchObject(
            { status: 'limited' }
        );
        await expect(post('disconnect', { provider, accountId: flow.attemptId })).rejects.toThrow();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        expect(await runConnectorCli(home, ['grants', 'google', 'none'])).toBe(0);
        expect(await store.read(provider)).toMatchObject({
            operations: [],
            consented: ['calendar', 'mail']
        });
        expect(await runConnectorCli(home, ['grants', 'google', 'mail'])).toBe(0);
        expect(await post('check', { provider })).toMatchObject({
            status: 'ready',
            operations: ['mail']
        });
    });

    it('never accepts credentials, redirects or elevated local permissions via companion input', async () => {
        const provider = 'google';
        const input = { provider, email, operations: ['mail'] };
        for (const extra of [
            { operations: [] },
            { operations: ['mail', 'mail'] },
            { operations: ['write'] },
            { clientSecret },
            { redirectUri },
            { code: 'fake' }
        ]) {
            await expect(post('start', { ...input, ...extra })).rejects.toThrow();
        }
        expect(await post('finish', { url: 'fake' })).toBeUndefined();
        const flow = await begin();
        providerResponses(googleMail);
        await finishOAuthReturn(home, flow.callback);
        await expect(
            post('grants', { provider, accountId: flow.attemptId, operations: ['calendar'] })
        ).rejects.toMatchObject({ status: 'limited' });
        configure(home, { origin: 'https://changed.example.test', port: 8282, enabled: true });
        await expect(begin(provider, flow.attemptId)).rejects.toThrow();
        expect(await status()).toMatchObject({
            accounts: [{ registered: false }, { registered: false }]
        });
    });

    it('accepts only selected Google reads and preserves pending OAuth', async () => {
        const input = { provider: 'google', email, operations: ['mail'] };
        for (const override of [
            { provider: 'microsoft' },
            { operations: [] },
            { operations: ['send'] },
            { args: ['gmail'] },
            { accountId: 'anything' }
        ])
            await expect(post('gws', { ...input, ...override })).rejects.toThrow();
        const attempt = await begin();
        await expect(post('gws', input)).rejects.toMatchObject({ status: 'revoked' });
        expect((await store.pending('google'))?.id).toBe(attempt.attemptId);
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('does not let a slow CLI check supersede a new OAuth flow', async () => {
        let attempt: string | undefined;
        const connectors = createConnectors(home, {
            runGws: async (args) => {
                if (args.includes('getProfile')) return { emailAddress: email };
                attempt ??= (await begin()).attemptId;
                return { resultSizeEstimate: 0 };
            }
        });
        await expect(
            connectors.connectGoogle(['mail'], email, undefined, 'attach')
        ).rejects.toMatchObject({ status: 'revoked' });
        expect(attempt).toBeTruthy();
        expect((await store.pending('google'))?.id).toBe(attempt);
        expect(await store.read('google')).toBeUndefined();
    });
    it('continues managing a host-only gws profile without importing credentials', async () => {
        const gws = vi.fn(async (args: readonly string[]) =>
            args.includes('getProfile') ? { emailAddress: email } : { resultSizeEstimate: 0 }
        );
        const legacy = createConnectors(home, { runGws: gws });
        const existing = await legacy.connectGoogle(['mail'], email);
        const metadata = path.join(home, 'connectors-v2', 'google.json');
        expect(await fs.readFile(metadata, 'utf8')).not.toContain('secret');
        const attempt = await begin('google', existing.accountId);
        await post('cancel', { provider: 'google', attemptId: attempt.attemptId });
        expect(await legacy.check('google')).toMatchObject({
            accountId: existing.accountId,
            status: 'ready'
        });
        expect(fetcher).not.toHaveBeenCalled();
        providerResponses(googleMail);
        const replacement = await begin('google', existing.accountId);
        await finishOAuthReturn(home, replacement.callback);
        await expect(fs.access(metadata)).rejects.toMatchObject({ code: 'ENOENT' });
        await smallModelOnly(home);
        const answer = await liveReply(
            home,
            'Show mail from sender@example.test',
            new AbortController().signal,
            undefined,
            undefined,
            { ask: vi.fn() }
        );
        expect(answer).toContain('1 matching mail header');
        expect(await store.read('google')).toMatchObject({ id: replacement.attemptId });
        await expect(
            post('gws', { provider: 'google', email, operations: ['mail'] })
        ).rejects.toMatchObject({ status: 'revoked' });
        await expect(status()).resolves.toMatchObject({
            accounts: expect.arrayContaining([
                expect.objectContaining({ googleMethod: 'oauth', accountId: replacement.attemptId })
            ])
        });
    });

    it('refuses symlinked client credentials and reports exact setup guidance without revealing secrets', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => {});
        for (const provider of ['google', 'microsoft']) {
            expect(await runConnectorCli(home, ['setup', provider])).toBe(0);
            expect(output.mock.calls.flat().join(' ')).toContain(
                `tars connect register ${provider}`
            );
        }
        const text = output.mock.calls.flat().join(' ');
        expect(text).toContain(redirectUri);
        expect(text).not.toContain(clientSecret);
        const file = path.join(home, 'connectors-v2', 'google.client.secret.json');
        const target = path.join(home, 'other.json');
        await fs.rename(file, target);
        await fs.symlink(target, file);
        await expect(begin()).rejects.toMatchObject({ status: 'unavailable' });
        expect(fetcher).not.toHaveBeenCalled();
    });
});

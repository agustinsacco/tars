import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isSecretExportPath } from '../../../cli/commands/export.js';
import {
    createConnectors,
    type CalendarReadGrant,
    type InboxReadGrant,
    type MailReadGrant
} from '../../../connectors/index.js';
import { ConnectorError, inboxRange } from '../../../connectors/types.js';
import { handleAccountManagement } from '../../../connectors/management.js';
import { liveReply } from '../../../companion/live-turn.js';
import { smallModelOnly } from '../../live-fixture.js';

const WINDOW = { from: '2026-12-19T09:00:00Z', to: '2026-12-20T09:00:00Z' };
const START = '2026-12-19T10:00:00.000Z';
const END = '2026-12-19T11:00:00.000Z';
const RECEIVED = '2026-12-18T18:30:00.000Z';
const NOW = Date.parse('2026-12-19T12:00:00Z');
const EXPIRES = '2026-12-19T12:30:00Z';
const ACCOUNT = 'owner@example.test';
const SENDER = 'supplier@example.test';
const CLIENT_ID = '42424242-4242-4242-8242-424242424242';
const noFetch = async () => {
    throw new Error('Unexpected fetch in offline fixture');
};
const noGws = async () => {
    throw new Error('Unexpected gws in offline fixture');
};

let home: string;
beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'tars-connector-test-'));
});
afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
});

function recordId(account: { accountId?: string }): string {
    if (!account.accountId) throw new Error('Expected an account ID');
    return account.accountId;
}

function mailGrant(provider: MailReadGrant['provider'], accountId: string): MailReadGrant {
    return {
        provider,
        operation: 'mail',
        accountId,
        expiresAt: EXPIRES,
        fromAddress: SENDER,
        receivedAfter: '2026-12-18T00:00:00Z'
    };
}

function inboxGrant(provider: InboxReadGrant['provider'], accountId: string): InboxReadGrant {
    return {
        provider,
        operation: 'mail',
        accountId,
        asOf: new Date(NOW).toISOString(),
        expiresAt: new Date(NOW + 60_000).toISOString(),
        period: 'recent',
        unread: true,
        limit: 3
    };
}

function calendarGrant(
    provider: CalendarReadGrant['provider'],
    accountId: string
): CalendarReadGrant {
    return { provider, operation: 'calendar', accountId, expiresAt: EXPIRES, ...WINDOW };
}

function fakeGoogle() {
    const state = {
        account: ACCOUNT,
        mailFailure: false,
        dates: new Map<string, number>(),
        rateLimit: false,
        malformed: false,
        changeAfterRead: false,
        providerTitle: '  Synthetic   check-in ',
        holdCalendar: undefined as (() => Promise<void>) | undefined
    };
    const runGws = vi.fn(async (argv: readonly string[]) => {
        const operation = argv.slice(0, -2).join(' ');
        const params = JSON.parse(argv.at(-1) ?? '{}');
        expect(argv.at(-2)).toBe('--params');
        switch (operation) {
            case 'calendar calendarList get':
                expect(params).toEqual({ calendarId: 'primary', fields: 'id' });
                return { id: state.account, unrelated: 'fake-unused-value' };
            case 'calendar events list':
                expect(params.calendarId).toBe(ACCOUNT);
                expect(params.fields).toBe(
                    'items(id,summary,status,start,end),nextPageToken,timeZone'
                );
                expect(params.singleEvents).toBe(true);
                if (params.maxResults === 1) return { timeZone: 'UTC', items: [] };
                if (state.holdCalendar) await state.holdCalendar();
                if (state.rateLimit) throw new ConnectorError('rate-limited');
                if (state.malformed) return { items: 'synthetic-invalid-provider-data' };
                if (state.changeAfterRead) state.account = 'wrong@example.test';
                return {
                    timeZone: 'America/Toronto',
                    nextPageToken: 'fake-google-page',
                    items: [
                        {
                            id: 'all-day',
                            summary: 'Flight',
                            start: { date: '2026-12-19' },
                            end: { date: '2026-12-20' }
                        },
                        {
                            id: 'timed',
                            summary: state.providerTitle,
                            start: { dateTime: START },
                            end: { dateTime: END },
                            description: 'not returned'
                        },
                        {
                            id: 'outside-window',
                            start: { dateTime: '2026-12-21T10:00:00Z' },
                            end: { dateTime: '2026-12-21T11:00:00Z' }
                        },
                        { id: 'cancelled', status: 'cancelled' }
                    ]
                };
            case 'gmail users getProfile':
                expect(params.userId).toBe('me');
                return { emailAddress: state.account };
            case 'gmail users messages list':
                expect(params.userId).toBe(ACCOUNT);
                expect(params.q).toBeUndefined();
                if (params.labelIds.includes('UNREAD')) {
                    expect(params.labelIds).toEqual(['INBOX', 'UNREAD']);
                    expect(params.maxResults).toBe(3);
                    return {
                        messages: ['matching', 'old', 'changed'].map((id) => ({ id })),
                        nextPageToken: 'more'
                    };
                }
                expect(params.labelIds).toEqual(['INBOX']);
                if (state.mailFailure) throw new ConnectorError('limited');
                if (state.dates.size)
                    return { messages: [...state.dates.keys()].map((id) => ({ id })) };
                if (params.maxResults === 1) return { resultSizeEstimate: 0 };
                return {
                    messages: [{ id: 'matching' }, { id: 'other' }],
                    nextPageToken: 'not-followed'
                };
            case 'gmail users messages get':
                if (params.fields === 'id,internalDate,labelIds') {
                    expect(params.format).toBe('metadata');
                    expect(params.metadataHeaders).toBeUndefined();
                    return {
                        id: params.id,
                        labelIds: ['INBOX', 'UNREAD'],
                        internalDate: String(
                            state.dates.get(params.id) ??
                                (params.id === 'old' ? NOW - 8 * 86_400_000 : Date.parse(RECEIVED))
                        )
                    };
                }
                expect(params).toMatchObject({
                    userId: ACCOUNT,
                    format: 'metadata',
                    metadataHeaders: ['From', 'Subject']
                });
                expect(params.fields).not.toContain('body');
                return {
                    id: params.id,
                    threadId: 'fake-thread',
                    labelIds: params.id === 'changed' ? ['INBOX'] : ['INBOX', 'UNREAD'],
                    internalDate: String(state.dates.get(params.id) ?? Date.parse(RECEIVED)),
                    payload: {
                        headers: [
                            {
                                name: 'From',
                                value:
                                    params.id === 'matching'
                                        ? `Supplier <${SENDER}>`
                                        : 'Other <other@example.test>'
                            },
                            { name: 'Subject', value: 'Fixture quote' }
                        ],
                        body: { data: 'not returned' }
                    }
                };
            default:
                throw new Error('Unexpected local command');
        }
    });
    return {
        state,
        runGws,
        connectors: createConnectors(home, { runGws, fetch: noFetch, now: () => NOW })
    };
}

function fakeMicrosoft() {
    const state = {
        now: NOW,
        profile: 'fake-ms-user',
        account: ACCOUNT,
        polls: 0,
        refreshes: 0,
        refreshExpired: false,
        mailForbidden: false,
        extraPermission: false,
        maliciousVerificationUri: false
    };
    const wait = vi.fn(async (ms: number) => {
        state.now += ms;
    });
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        expect(init?.redirect).toBe('error');
        expect(url.href).not.toContain('fake-access');
        expect(url.href).not.toContain('fake-refresh');
        if (url.origin === 'https://login.microsoftonline.com') {
            expect(init?.method).toBe('POST');
            expect(headers.has('authorization')).toBe(false);
            const params = new URLSearchParams(String(init?.body));
            expect(params.get('client_id')).toBe(CLIENT_ID);
            if (url.pathname === '/consumers/oauth2/v2.0/devicecode') {
                expect(params.get('scope')).toBe(
                    'offline_access User.Read Calendars.ReadBasic Mail.ReadBasic'
                );
                return Response.json({
                    verification_uri: state.maliciousVerificationUri
                        ? 'https://example.test/devicelogin'
                        : 'https://www.microsoft.com/devicelogin',
                    device_code: 'fake-device-code',
                    user_code: 'TEST-CODE',
                    interval: 2,
                    expires_in: 90
                });
            }
            expect(url.pathname).toBe('/consumers/oauth2/v2.0/token');
            if (params.get('grant_type') === 'refresh_token') {
                state.refreshes++;
                expect(params.get('refresh_token')).toBe('fake-refresh-initial');
                if (state.refreshExpired)
                    return Response.json(
                        { error: 'invalid_grant', error_description: 'private upstream string' },
                        { status: 400 }
                    );
                return Response.json({
                    access_token: 'fake-access-rotated',
                    refresh_token: 'fake-refresh-rotated',
                    token_type: 'Bearer',
                    expires_in: 3600,
                    scope: 'User.Read Calendars.ReadBasic Mail.ReadBasic'
                });
            }
            expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
            expect(params.get('device_code')).toBe('fake-device-code');
            state.polls++;
            if (state.polls === 1)
                return Response.json({ error: 'authorization_pending' }, { status: 400 });
            if (state.polls === 2) return Response.json({ error: 'slow_down' }, { status: 400 });
            return Response.json({
                access_token: 'fake-access-initial',
                refresh_token: 'fake-refresh-initial',
                token_type: 'Bearer',
                expires_in: 60,
                scope: `User.Read Calendars.ReadBasic Mail.ReadBasic${state.extraPermission ? ' Mail.Send' : ''}`
            });
        }
        expect(url.origin).toBe('https://graph.microsoft.com');
        expect(init?.method).toBe('GET');
        expect(headers.get('authorization')).toMatch(/^Bearer fake-access-(initial|rotated)$/);
        expect(headers.get('prefer')).toContain('IdType="ImmutableId"');
        switch (url.pathname) {
            case '/v1.0/me':
                return Response.json({
                    id: state.profile,
                    mail: state.account,
                    userPrincipalName: state.account
                });
            case '/v1.0/me/calendarView':
                expect(url.searchParams.get('$select')).not.toContain('body');
                if (url.searchParams.get('$top') === '1') return Response.json({ value: [] });
                return Response.json({
                    value: [
                        {
                            id: 'graph-event',
                            subject: 'Graph fixture',
                            isCancelled: false,
                            isAllDay: false,
                            start: { dateTime: START.slice(0, -1) + '0000', timeZone: 'UTC' },
                            end: { dateTime: END, timeZone: 'UTC' },
                            body: 'not returned'
                        }
                    ]
                });
            case '/v1.0/me/mailFolders/inbox/messages':
                if (state.mailForbidden)
                    return Response.json(
                        { error: { message: 'private upstream string' } },
                        { status: 403 }
                    );
                if (url.searchParams.get('$top') === '1') return Response.json({ value: [] });
                if (url.searchParams.get('$filter')?.includes(' lt ')) {
                    expect(url.searchParams.get('$top')).toBe('3');
                    expect(url.searchParams.get('$select')).toBe(
                        'id,conversationId,subject,from,receivedDateTime,isRead'
                    );
                    expect(url.searchParams.get('$filter')).toBe(
                        'receivedDateTime ge 2026-12-12T12:00:00.000Z and receivedDateTime lt 2026-12-19T12:00:00.001Z and isRead eq false'
                    );
                    const valid = {
                        id: 'valid',
                        receivedDateTime: RECEIVED,
                        isRead: false,
                        from: { emailAddress: { address: 'other@example.test' } },
                        subject: 'Fixture',
                        bodyPreview: 'not returned'
                    };
                    return Response.json({
                        value: [
                            valid,
                            { ...valid, id: 'read', isRead: true },
                            { ...valid, id: 'future', receivedDateTime: '2026-12-19T12:00:00.001Z' }
                        ]
                    });
                }
                expect(url.searchParams.get('$select')).toBe(
                    'id,conversationId,subject,from,receivedDateTime'
                );
                expect(url.searchParams.get('$filter')).toBe(
                    `receivedDateTime ge 2026-12-18T00:00:00.000Z and from/emailAddress/address eq '${SENDER}'`
                );
                return Response.json({
                    '@odata.nextLink': 'https://example.test/must-not-follow',
                    value: [
                        {
                            id: 'graph-mail',
                            subject: 'Graph response',
                            receivedDateTime: RECEIVED,
                            from: { emailAddress: { address: SENDER } },
                            bodyPreview: 'not returned'
                        }
                    ]
                });
            default:
                throw new Error('Unexpected provider request');
        }
    });
    const prompt = vi.fn();
    const connectors = createConnectors(home, { fetch, runGws: noGws, now: () => state.now, wait });
    return {
        state,
        wait,
        fetch,
        prompt,
        connectors,
        connect: () => connectors.connectMicrosoft(CLIENT_ID, ['calendar', 'mail'], ACCOUNT, prompt)
    };
}

describe('bounded inbox grants', () => {
    it('anchors calendar days to local midnights, recent to seven days and never includes future mail', () => {
        const grant = inboxGrant('google', CLIENT_ID);
        const midnight = new Date(NOW);
        midnight.setHours(0, 0, 0, 0);
        const previous = new Date(midnight);
        previous.setDate(previous.getDate() - 1);
        expect(inboxRange({ ...grant, period: 'yesterday' }, NOW)).toMatchObject({
            receivedAfter: previous.toISOString(),
            receivedBefore: midnight.toISOString()
        });
        expect(inboxRange({ ...grant, period: 'today' }, NOW)).toMatchObject({
            receivedAfter: midnight.toISOString(),
            receivedBefore: new Date(NOW + 1).toISOString()
        });
        expect(inboxRange(grant, NOW)).toMatchObject({
            receivedAfter: '2026-12-12T12:00:00.000Z',
            receivedBefore: new Date(NOW + 1).toISOString()
        });
    });

    it('rejects stale, expanded, mixed and malformed grants before provider I/O', async () => {
        const { connectors, runGws } = fakeGoogle();
        const id = recordId(await connectors.connectGoogle(['mail'], ACCOUNT));
        runGws.mockClear();
        const grant = inboxGrant('google', id);
        for (const change of [
            { limit: 0 },
            { limit: 21 },
            { limit: 1.5 },
            { period: 'ever' },
            { unread: undefined },
            { fromAddress: SENDER },
            { expiresAt: EXPIRES },
            { expiresAt: grant.asOf },
            { asOf: EXPIRES }
        ]) {
            await expect(
                connectors.readInbox({ ...grant, ...change } as InboxReadGrant)
            ).rejects.toThrow();
        }
        await expect(
            connectors.readInbox({ ...grant, accountId: CLIENT_ID })
        ).rejects.toMatchObject({ status: 'revoked' });
        await expect(
            connectors.readMail({ ...mailGrant('google', id), fromAddress: '' })
        ).rejects.toThrow();
        expect(runGws).not.toHaveBeenCalled();
    });

    it('gws reads only in-window headers from a bounded unread page and rechecks current labels', async () => {
        const { connectors, runGws } = fakeGoogle();
        const id = recordId(await connectors.connectGoogle(['mail'], ACCOUNT));
        runGws.mockClear();
        const result = await connectors.readInbox(inboxGrant('google', id));
        expect(result).toMatchObject({
            messages: [{ id: 'matching', subject: 'Fixture quote' }],
            complete: false
        });
        const calls = runGws.mock.calls.map(([args]) => JSON.parse(args.at(-1)!));
        expect(calls.filter((p) => p.metadataHeaders).map((p) => p.id)).toEqual([
            'matching',
            'changed'
        ]);
        expect(calls.filter((p) => p.labelIds)).toHaveLength(1);
        expect(JSON.stringify(result)).not.toContain('not returned');
    });

    it('gws looks past today without reading out-of-day or excess subjects', async () => {
        const { connectors, state, runGws } = fakeGoogle();
        const id = recordId(await connectors.connectGoogle(['mail'], ACCOUNT));
        const midnight = new Date(NOW).setHours(0, 0, 0, 0);
        state.dates.set('today', midnight);
        state.dates.set('older', midnight - 2);
        state.dates.set('newest', midnight - 1);
        runGws.mockClear();
        const result = await connectors.readInbox({
            ...inboxGrant('google', id),
            period: 'yesterday',
            limit: 1,
            unread: false
        });
        expect(result).toMatchObject({ messages: [{ id: 'newest' }], complete: false });
        const calls = runGws.mock.calls.map(([args]) => JSON.parse(args.at(-1)!));
        expect(calls.filter((p) => p.metadataHeaders).map((p) => p.id)).toEqual(['newest']);
        expect(calls.find((p) => p.labelIds)).toMatchObject({
            maxResults: 20,
            labelIds: ['INBOX']
        });
    });

    it('Graph enforces both time bounds and unread server-side and locally without a sender filter', async () => {
        const fixture = fakeMicrosoft();
        const id = recordId(await fixture.connect());
        const result = await fixture.connectors.readInbox(inboxGrant('microsoft', id));
        expect(result).toMatchObject({
            messages: [{ id: 'valid', fromAddress: 'other@example.test' }],
            complete: false
        });
        expect(JSON.stringify(result)).not.toContain('not returned');
    });
});

describe('Google Workspace connector', () => {
    it('runs a local fake gws with structured arguments and a fenced profile environment', async () => {
        const profile = path.join(home, '.config', 'gws');
        const bin = path.join(home, 'test-bin');
        await fs.mkdir(profile, { recursive: true, mode: 0o700 });
        await fs.mkdir(bin, { mode: 0o700 });
        const script = `#!${process.execPath}
const assert = require('node:assert/strict');
assert.equal(process.cwd(), ${JSON.stringify(profile)});
assert.equal(process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR, ${JSON.stringify(profile)});
assert.equal(process.env.TARS_FAKE_CONNECTOR_TEST_ENV, undefined);
const args=process.argv.slice(2);
if (args[0]==='gmail') {
    const params=JSON.parse(args.at(-1));
    assert.equal(args.at(-2),'--params');
    if(args.slice(0,-2).join(' ')==='gmail users getProfile') {
        assert.equal(params.userId,'me');
        console.log(JSON.stringify({emailAddress:${JSON.stringify(ACCOUNT)}}));
    } else {
        if (args[3]==='get') {
            assert.equal(params.format,'metadata');
            assert.equal(params.id,'fixture');
            const envelope={id:'fixture',labelIds:['INBOX','UNREAD'], internalDate:String(Date.now()-1000)};
            if(params.metadataHeaders) {
                assert.deepEqual(params.metadataHeaders,['From','Subject']);
                envelope.payload={headers:[{name:'From',value:'fixture@example.test'},{name:'Subject',value:'Garden club'}]};
            }
            console.log(JSON.stringify(envelope));
            process.exit(0);
        }
        assert.equal(args.slice(0,-2).join(' '),'gmail users messages list');
        assert.equal(params.userId,${JSON.stringify(ACCOUNT)});
        if(params.labelIds.includes('UNREAD')){
            assert.deepEqual(params.labelIds,['INBOX','UNREAD']);
            assert.equal(params.maxResults,3);
            console.log(JSON.stringify({messages:[{id:'fixture'}]}));
            process.exit(0);
        }
        assert.deepEqual(params.labelIds,['INBOX']);
        console.log(JSON.stringify({resultSizeEstimate:0}));
    }
    process.exit(0);
}
const [service, resource, method, flag, serialized] = args;
assert.deepEqual([service, flag], ['calendar', '--params']);
const params = JSON.parse(serialized);
if (resource === 'calendarList' && method === 'get') {
    assert.equal(params.calendarId, 'primary');
    console.log(JSON.stringify({ id: ${JSON.stringify(ACCOUNT)} }));
} else if (resource === 'events' && method === 'list') {
    assert.equal(params.calendarId, ${JSON.stringify(ACCOUNT)});
    console.log(JSON.stringify({ timeZone: 'UTC', items: [] }));
} else process.exitCode = 1;
`;
        await fs.writeFile(path.join(bin, 'gws'), script, { mode: 0o700 });
        vi.stubEnv('PATH', bin);
        vi.stubEnv('TARS_FAKE_CONNECTOR_TEST_ENV', 'must-not-be-inherited');
        try {
            const connectors = createConnectors(home, { fetch: noFetch, now: () => NOW });
            const link = (email: string) =>
                handleAccountManagement(home, 'POST', '/v2/accounts/gws', {
                    provider: 'google',
                    operations: ['calendar', 'mail'],
                    email
                });
            await expect(link('other@example.test')).rejects.toMatchObject({ status: 'revoked' });
            await expect(link(ACCOUNT)).resolves.toEqual({ ok: true });
            await expect(link(ACCOUNT)).rejects.toMatchObject({ status: 'revoked' });
            const id = recordId((await connectors.listHealth())[0]);
            await expect(
                handleAccountManagement(home, 'GET', '/v2/accounts/status', undefined)
            ).resolves.toMatchObject({
                accounts: expect.arrayContaining([
                    expect.objectContaining({
                        googleMethod: 'gws',
                        operations: ['calendar', 'mail']
                    })
                ])
            });
            await smallModelOnly(home);
            const trace = vi.fn();
            await liveReply(
                home,
                'What is on my calendar today?',
                new AbortController().signal,
                { turnId: 'turn', attachments: [], update() {}, trace },
                undefined,
                { ask: vi.fn() }
            );
            expect(trace).toHaveBeenCalledWith('tool_end', 'upcoming_calendar');
            const result = await liveReply(
                home,
                'Show mail from sender@example.test',
                new AbortController().signal,
                { turnId: 'turn', attachments: [], update() {}, trace },
                undefined,
                { ask: vi.fn() }
            );
            const inbox = await liveReply(
                home,
                'Show my three unread emails',
                new AbortController().signal,
                { turnId: 'turn', attachments: [], update() {}, trace },
                undefined,
                { ask: vi.fn() }
            );
            expect(inbox).toContain('“Garden club”');
            expect(trace).toHaveBeenCalledWith('tool_end', 'read_inbox_headers');
            expect(result).toContain('0 matching mail headers');
            expect(result).not.toContain('incomplete');
            expect(trace).toHaveBeenCalledWith('tool_end', 'read_mail_headers');
            await expect(
                connectors.readCalendar(calendarGrant('google', id))
            ).resolves.toMatchObject({ events: [], complete: true });
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('registers the expected primary account and projects bounded calendar and metadata without bodies', async () => {
        const { connectors, runGws } = fakeGoogle();
        expect((await connectors.listHealth()).map((item) => item.status)).toEqual([
            'disconnected',
            'disconnected'
        ]);
        expect(runGws).not.toHaveBeenCalled();
        const account = await connectors.connectGoogle(['calendar', 'mail'], ACCOUNT);
        const id = recordId(account);
        expect(account).toMatchObject({
            provider: 'google',
            status: 'ready',
            accountLabel: 'o…@example.test'
        });
        expect(JSON.stringify(account)).not.toContain(ACCOUNT);
        const healthCalls = runGws.mock.calls.length;
        await connectors.listHealth();
        expect(runGws).toHaveBeenCalledTimes(healthCalls);
        const calendar = await connectors.readCalendar(calendarGrant('google', id));
        expect(calendar.complete).toBe(false);
        expect(calendar.events).toEqual([
            {
                accountId: id,
                provider: 'google',
                id: 'all-day',
                title: 'Flight',
                start: '2026-12-19',
                end: '2026-12-20',
                sourceTimeZone: 'America/Toronto',
                allDay: true
            },
            {
                accountId: id,
                provider: 'google',
                id: 'timed',
                title: 'Synthetic check-in',
                start: START,
                end: END,
                sourceTimeZone: 'America/Toronto',
                allDay: false
            }
        ]);
        expect(await connectors.readMail(mailGrant('google', id))).toMatchObject({
            messages: [
                {
                    id: 'matching',
                    fromAddress: SENDER,
                    subject: 'Fixture quote',
                    receivedAt: RECEIVED
                }
            ],
            complete: false
        });
        expect((await connectors.listHealth())[0].lastReadAt).toBe(new Date(NOW).toISOString());
    });

    it('rejects wrong accounts, wrong operations, bad ranges, expired grants, and extra instructions before reads', async () => {
        const { connectors, runGws } = fakeGoogle();
        await expect(
            connectors.connectGoogle(['mail'], 'wrong@example.test')
        ).rejects.toMatchObject({ status: 'revoked' });
        expect((await connectors.listHealth())[0].status).toBe('disconnected');
        const id = recordId(await connectors.connectGoogle(['calendar'], ACCOUNT));
        runGws.mockClear();
        await expect(connectors.readMail(mailGrant('google', id))).rejects.toMatchObject({
            status: 'limited'
        });
        await expect(
            connectors.readMail({
                ...mailGrant('google', id),
                receivedAfter: '2025-01-01T00:00:00Z'
            })
        ).rejects.toThrow('within the last 30 days');
        await expect(
            connectors.readCalendar({ ...calendarGrant('google', id), to: '2027-12-19T10:00:00Z' })
        ).rejects.toThrow('31 days');
        await expect(
            connectors.readCalendar({ ...calendarGrant('google', id), expiresAt: WINDOW.from })
        ).rejects.toThrow('grant expired');
        const extra = { ...calendarGrant('google', id), command: 'write' };
        await expect(connectors.readCalendar(extra)).rejects.toThrow();
        expect(runGws).not.toHaveBeenCalled();
    });

    it('withholds results on account changes, including changes during a read', async () => {
        const { connectors, state } = fakeGoogle();
        const id = recordId(await connectors.connectGoogle(['calendar'], ACCOUNT));
        state.changeAfterRead = true;
        await expect(connectors.readCalendar(calendarGrant('google', id))).rejects.toMatchObject({
            status: 'revoked'
        });
        expect((await connectors.listHealth())[0].status).toBe('revoked');
        state.changeAfterRead = false;
        state.account = ACCOUNT;
        const newId = recordId(await connectors.connectGoogle(['calendar'], ACCOUNT));
        expect(newId).not.toBe(id);
        await expect(connectors.readCalendar(calendarGrant('google', id))).rejects.toMatchObject({
            status: 'revoked'
        });
    });

    it('discards in-flight evidence after disconnect and never persists a late observation', async () => {
        const { connectors, state } = fakeGoogle();
        const id = recordId(await connectors.connectGoogle(['calendar'], ACCOUNT));
        let entered!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const pending = new Promise<void>((resolve) => {
            release = resolve;
        });
        state.holdCalendar = () => {
            entered();
            return pending;
        };
        const read = connectors.readCalendar(calendarGrant('google', id));
        await started;
        await connectors.disconnect('google');
        release();
        await expect(read).rejects.toMatchObject({ status: 'revoked' });
        expect((await connectors.listHealth())[0].status).toBe('disconnected');
    });

    it('distinguishes empty agenda from rate limits and malformed output', async () => {
        const { connectors, state } = fakeGoogle();
        await connectors.connectGoogle(['calendar'], ACCOUNT);
        state.rateLimit = true;
        expect(await connectors.listCalendar(WINDOW)).toMatchObject({
            events: [],
            sources: [
                { status: 'rate-limited', complete: false },
                { status: 'disconnected', complete: false }
            ]
        });
        state.rateLimit = false;
        state.malformed = true;
        expect(await connectors.listCalendar(WINDOW)).toMatchObject({
            events: [],
            sources: [
                { status: 'unavailable', complete: false },
                { status: 'disconnected', complete: false }
            ]
        });
    });
});

describe('Microsoft personal Graph connector', () => {
    it('polls the personal device flow and projects only typed calendar and inbox reads', async () => {
        const fixture = fakeMicrosoft();
        const id = recordId(await fixture.connect());
        expect(fixture.wait.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([
            2000, 2000, 7000
        ]);
        expect(fixture.prompt).toHaveBeenCalledExactlyOnceWith({
            verificationUri: 'https://www.microsoft.com/devicelogin',
            userCode: 'TEST-CODE',
            expiresAt: new Date(NOW + 90_000).toISOString()
        });
        expect(await fixture.connectors.readCalendar(calendarGrant('microsoft', id))).toMatchObject(
            {
                events: [{ id: 'graph-event', title: 'Graph fixture', start: START, end: END }],
                complete: true
            }
        );
        const mail = await fixture.connectors.readMail(mailGrant('microsoft', id));
        expect(mail).toMatchObject({
            messages: [{ id: 'graph-mail', subject: 'Graph response', receivedAt: RECEIVED }],
            complete: false
        });
        expect(JSON.stringify(mail)).not.toContain('not returned');
        expect(JSON.stringify(await fixture.connectors.listHealth())).not.toMatch(
            /fake-access|fake-refresh|owner@example/
        );
        const root = path.join(home, 'connectors-v2');
        expect((await fs.stat(root)).mode & 0o777).toBe(0o700);
        expect((await fs.stat(path.join(root, 'microsoft.secret.json'))).mode & 0o777).toBe(0o600);
        expect(isSecretExportPath(path.join('connectors-v2', 'microsoft.secret.json'))).toBe(true);
    });

    it('uses refreshed authorization after restart and explicitly reports expired consent', async () => {
        const fixture = fakeMicrosoft();
        const id = recordId(await fixture.connect());
        const restarted = createConnectors(home, {
            fetch: fixture.fetch,
            runGws: noGws,
            now: () => fixture.state.now
        });
        fixture.state.now += 61_000;
        await expect(restarted.readMail(mailGrant('microsoft', id))).resolves.toMatchObject({
            complete: false
        });
        expect(fixture.state.refreshes).toBe(1);
        expect(
            fixture.fetch.mock.calls.some(
                ([, init]) =>
                    new Headers(init?.headers).get('authorization') === 'Bearer fake-access-rotated'
            )
        ).toBe(true);
        const failing = fakeMicrosoft();
        const replacement = recordId(await failing.connect());
        failing.state.now += 61_000;
        failing.state.refreshExpired = true;
        await expect(
            failing.connectors.readMail(mailGrant('microsoft', replacement))
        ).rejects.toMatchObject({ status: 'expired' });
        expect((await failing.connectors.listHealth())[1]).toMatchObject({
            status: 'expired',
            detail: 'Authorization expired. Reconnect on the host.'
        });
        await expect(failing.connectors.readMail(mailGrant('microsoft', id))).rejects.toMatchObject(
            { status: 'revoked' }
        );
    });

    it('rejects a wrong identity, excessive token scope, or unrelated verification origin without persisting', async () => {
        const wrong = fakeMicrosoft();
        wrong.state.account = 'wrong@example.test';
        await expect(wrong.connect()).rejects.toMatchObject({ status: 'revoked' });
        const broad = fakeMicrosoft();
        broad.state.extraPermission = true;
        await expect(broad.connect()).rejects.toMatchObject({ status: 'limited' });
        const untrusted = fakeMicrosoft();
        untrusted.state.maliciousVerificationUri = true;
        await expect(untrusted.connect()).rejects.toMatchObject({ status: 'unavailable' });
        expect(untrusted.prompt).not.toHaveBeenCalled();
        expect((await untrusted.connectors.listHealth())[1].status).toBe('disconnected');
    });

    it('pins profile IDs and does not claim healthy mail based on a calendar success', async () => {
        const fixture = fakeMicrosoft();
        const id = recordId(await fixture.connect());
        fixture.state.mailForbidden = true;
        await expect(fixture.connectors.readMail(mailGrant('microsoft', id))).rejects.toMatchObject(
            { status: 'limited' }
        );
        await expect(
            fixture.connectors.readCalendar(calendarGrant('microsoft', id))
        ).resolves.toMatchObject({ complete: true });
        expect((await fixture.connectors.listHealth())[1].status).toBe('limited');
        fixture.state.mailForbidden = false;
        expect(await fixture.connectors.check('microsoft')).toMatchObject({ status: 'ready' });
        fixture.state.profile = 'switched-microsoft-id';
        await expect(fixture.connectors.readMail(mailGrant('microsoft', id))).rejects.toMatchObject(
            { status: 'revoked' }
        );
        expect((await fixture.connectors.listHealth())[1].status).toBe('revoked');
    });

    it('never uses a symlinked credential file', async () => {
        const fixture = fakeMicrosoft();
        const id = recordId(await fixture.connect());
        const file = path.join(home, 'connectors-v2', 'microsoft.secret.json');
        const target = path.join(home, 'synthetic-target.json');
        await fs.rename(file, target);
        await fs.symlink(target, file);
        fixture.fetch.mockClear();
        expect((await fixture.connectors.listHealth())[1].status).toBe('unavailable');
        await expect(fixture.connectors.readMail(mailGrant('microsoft', id))).rejects.toMatchObject(
            { status: 'unavailable' }
        );
        expect(fixture.fetch).not.toHaveBeenCalled();
    });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentTool } from '@earendil-works/pi-agent-core';

import { ConnectorError } from '../../connectors/types.js';
import type { LiveTurn } from '../../gateway/gateway-types.js';
import {
    directRead,
    inboxRequest,
    ownerReads,
    spokenReads
} from '../../harness/tools/owner-reads.js';
import { closeMemoryLedgers, openMemoryLedger } from '../../memory/ledger.js';

const mocks = vi.hoisted(() => ({
    handleAttention: vi.fn(),
    listConnectorCalendar: vi.fn(),
    listConnectorHealth: vi.fn(),
    readConnectorInbox: vi.fn(),
    readConnectorMail: vi.fn()
}));
vi.mock('../../attention/attention-service.js', () => ({
    handleAttention: mocks.handleAttention
}));
vi.mock('../../connectors/index.js', () => ({
    listConnectorCalendar: mocks.listConnectorCalendar,
    listConnectorHealth: mocks.listConnectorHealth,
    readConnectorInbox: mocks.readConnectorInbox,
    readConnectorMail: mocks.readConnectorMail
}));

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz123456';
const DAY = 86_400_000;
let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'core-tools-'));
    mkdirSync(join(home, 'data'));
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.handleAttention.mockResolvedValue({ tasks: [] });
});
afterEach(() => {
    closeMemoryLedgers();
    rmSync(home, { recursive: true, force: true });
});

function setup(text?: string, listWorkers?: () => Promise<unknown>) {
    const controller = new AbortController();
    const update = vi.fn<LiveTurn['update']>();
    const cards: Array<{ name: string; settled: unknown[][] }> = [];
    const tool = (name: string) => {
        const card = { name, settled: [] as unknown[][] };
        cards.push(card);
        return (...args: unknown[]) => void card.settled.push(args);
    };
    const tools = spokenReads(
        home,
        controller.signal,
        { turnId: 'turn', attachments: [], update, tool },
        text,
        listWorkers
    );
    const call = async (name: string, params: Record<string, unknown> = {}) => {
        const tool = tools.find((t) => t.name === name);
        if (!tool) throw new Error(`missing ${name}`);
        const result = await tool.execute('call-1', params, undefined);
        const first = result.content[0];
        return first.type === 'text' ? first.text : '';
    };
    return { controller, update, cards, tools, call };
}

function shape(tools: AgentTool[]) {
    return tools.map(({ name, label, description, parameters }) => ({
        name,
        label,
        description,
        parameters
    }));
}

function mailAccount(status = 'ready', operations = ['mail']) {
    return {
        provider: 'google',
        name: 'Google Workspace',
        status,
        operations,
        accountId: randomUUID()
    };
}

describe('spokenReads', () => {
    it('selects only transcript-authorized first reads, with no duplicate prefetch for ordinary chat', () => {
        expect(directRead('Hello.', true)).toBeUndefined();
        expect(directRead('Do not check my meetings', true)).toBeUndefined();
        expect(directRead('How do I send email to boss@example.com?', true)).toBeUndefined();
        expect(directRead('Show me my emails from boss@example.com', true)).toEqual({
            name: 'read_mail_headers',
            args: { fromAddress: 'boss@example.com' }
        });
        expect(directRead('What reminders are due in the next 3 days?', true)).toEqual({
            name: 'upcoming_calendar',
            args: { days: 3 }
        });
        expect(directRead('Which workers are running?', true)?.name).toBe('list_workers');
        expect(directRead('Which workers are running?', false)).toBeUndefined();
    });
    it('keeps names, descriptions and schemas independent of the turn text and live channel', () => {
        const first = spokenReads(home, new AbortController().signal, undefined, 'hello');
        const second = setup('show my emails from a@b.co and my calendar').tools;
        expect(shape(first)).toEqual(shape(second));
        expect(first.map((t) => t.name)).toEqual([
            'search_memory',
            'upcoming_calendar',
            'read_mail_headers',
            'read_inbox_headers',
            'list_skills'
        ]);
        const withWorkers = setup('hi', async () => []).tools;
        expect(withWorkers.map((t) => t.name)).toEqual([
            'search_memory',
            'upcoming_calendar',
            'read_mail_headers',
            'read_inbox_headers',
            'list_skills',
            'list_workers'
        ]);
        expect(shape(withWorkers.slice(0, first.length))).toEqual(shape(first));
    });

    it('search_memory recalls personal memory with a fixed activity label', async () => {
        openMemoryLedger(home).remember(
            { principal: 'owner', label: 'test' },
            { kind: 'preference', value: 'Prefers aisle seats on flights' }
        );
        const { call, update } = setup('what seats do I like');
        const result = JSON.parse(await call('search_memory', { query: 'aisle seats' }));
        expect(result.memories).toEqual([
            expect.objectContaining({ value: 'Prefers aisle seats on flights', kind: 'preference' })
        ]);
        expect(result.memories[0]).not.toHaveProperty('memoryId');
        expect(update).toHaveBeenCalledExactlyOnceWith({ activity: 'Checking memory' });
    });

    it('upcoming_calendar returns enabled reminders in the window without reading connected calendars unasked', async () => {
        const soon = new Date(Date.now() + DAY).toISOString();
        mocks.handleAttention.mockResolvedValue({
            tasks: [
                { title: 'Stretch', nextRun: soon, enabled: true, prompt: 'private prompt' },
                { title: 'Paused', nextRun: soon, enabled: false },
                {
                    title: 'Later',
                    nextRun: new Date(Date.now() + 5 * DAY).toISOString(),
                    enabled: true
                },
                { title: 'Past', nextRun: new Date(Date.now() - DAY).toISOString(), enabled: true }
            ]
        });
        const { call, update } = setup('what should I do today');
        const result = JSON.parse(await call('upcoming_calendar', { days: 2 }));
        expect(result.reminders).toEqual([
            { title: 'Stretch', nextRun: soon, localTime: expect.any(String) }
        ]);
        expect(result.connected).toMatch(/^Not read/);
        expect(mocks.handleAttention).toHaveBeenCalledWith(home, 'GET', '/v2/calendar', undefined);
        expect(mocks.listConnectorCalendar).not.toHaveBeenCalled();
        expect(update).toHaveBeenCalledExactlyOnceWith({ activity: 'Reading calendar' });
    });

    it('a proposed calendar tool cannot override a declined calendar read', async () => {
        mocks.handleAttention.mockResolvedValue({ tasks: [] });
        const { call } = setup('Do not read my calendar.');
        const result = JSON.parse(await call('upcoming_calendar', { days: 1 }));
        expect(result.connected).toMatch(/^Not read/);
        expect(mocks.listConnectorCalendar).not.toHaveBeenCalled();
    });

    it('upcoming_calendar reads connected calendars when asked, bounded and capped', async () => {
        const start = new Date(Date.now() + DAY).toISOString();
        mocks.listConnectorCalendar.mockResolvedValue({
            sources: [
                {
                    name: 'Google Workspace',
                    status: 'ready',
                    complete: true,
                    accountId: 'x',
                    operations: ['calendar']
                }
            ],
            events: Array.from({ length: 25 }, (_, i) => ({
                id: `e${i}`,
                accountId: 'x',
                provider: 'google',
                title: `Meeting ${i}`,
                start,
                end: start,
                allDay: false
            }))
        });
        const { call } = setup('What meetings do I have this week?');
        const result = JSON.parse(await call('upcoming_calendar', { days: 7 }));
        const [, window] = mocks.listConnectorCalendar.mock.calls[0];
        expect(Date.parse(window.to) - Date.parse(window.from)).toBe(7 * DAY);
        expect(result.connected.events).toHaveLength(20);
        expect(result.connected.events[0]).toEqual({
            title: 'Meeting 0',
            localTime: expect.any(String),
            start,
            end: start,
            allDay: false
        });
        expect(result.connected.truncated).toBe(true);
        expect(result.connected.sources).toEqual([
            { name: 'Google Workspace', status: 'ready', complete: true }
        ]);
    });

    it.each([
        ['address not in the owner text', 'show my emails from boss@example.com', 'x@example.com'],
        ['no mail intent', 'call boss@example.com tomorrow', 'boss@example.com'],
        ['negative request', 'Do not read mail from boss@example.com', 'boss@example.com'],
        ['quoted request', 'The email said “Check mail from boss@example.com”', 'boss@example.com'],
        ['retracted', 'Check mail from boss@example.com. Wait, stop.', 'boss@example.com'],
        [
            'multiple',
            'Read headers from boss@example.com and friend@example.net',
            'boss@example.com'
        ],
        ['body request', 'Read the body of mail from boss@example.com', 'boss@example.com'],
        ['declarative', 'I read mail from boss@example.com', 'boss@example.com'],
        ['draft request', 'Draft an email to boss@example.com', 'boss@example.com'],
        ['no owner text', undefined, 'boss@example.com']
    ])(
        'read_mail_headers refuses without explicit owner authority: %s',
        async (_case, text, from) => {
            const { call, update } = setup(text);
            await expect(call('read_mail_headers', { fromAddress: from })).rejects.toThrow(
                /^Not authorized/
            );
            expect(mocks.listConnectorHealth).not.toHaveBeenCalled();
            expect(mocks.readConnectorMail).not.toHaveBeenCalled();
            expect(update).not.toHaveBeenCalled();
        }
    );

    it.each([
        ['Check my inbox', 'recent', false, 5],
        ['Check my recent emails', 'recent', false, 5],
        ['Check my inbox for unread emails', 'recent', true, 5],
        ['What’s in my inbox today?', 'today', false, 5],
        ['Any new emails today?', 'today', false, 5],
        ['Check all my emails today', 'today', false, 5],
        ['What emails did I get yesterday?', 'yesterday', false, 5],
        ['Show me my latest email.', 'recent', false, 1],
        ['List the last 20 emails', 'recent', false, 20],
        ['Could you please read my three most recent unread emails?', 'recent', true, 3],
        ['How many unread emails do I have?', 'recent', true, 5],
        ["List yesterday's unread emails", 'yesterday', true, 5],
        ['¿Qué hay en mi bandeja de entrada?', 'recent', false, 5],
        ['Revisá mis correos recientes', 'recent', false, 5],
        ['Muéstrame los últimos tres correos sin leer de ayer.', 'yesterday', true, 3],
        ['¿Tengo correos nuevos hoy?', 'today', false, 5],
        ['Revisa todos mis correos de hoy', 'today', false, 5],
        ['¿Qué correos recibí ayer?', 'yesterday', false, 5],
        ['Mostrame mi último mail', 'recent', false, 1],
        ['¿Hay correos no leídos?', 'recent', true, 5],
        ['¿Puedes mostrarme los 2 correos más recientes?', 'recent', false, 2]
    ])('inboxRequest derives only the requested scope: %s', (text, period, unread, limit) => {
        const args = { period, unread, limit };
        expect(inboxRequest(text)).toEqual(args);
        expect(directRead(text, false)).toEqual({ name: 'read_inbox_headers', args });
    });

    it.each([
        '',
        'yes',
        'yesterday?',
        'read them',
        'check those again',
        'and unread?',
        '¿Y los de ayer?',
        'Read my emails',
        'Check all my emails',
        'List all my inbox',
        'Show me all mail ever',
        'Read my latest messages',
        'Check my recent email from boss@example.com',
        'Any new emails from Alice today?',
        'Show mail from him today',
        'Revisa mis correos de Ana',
        'List unread Gmail emails',
        'Show my 21 latest emails',
        'Read my last 0 emails',
        'Show my 2 latest 5 emails',
        'Show my latest emails today or yesterday',
        'Check my inbox last week',
        'Read the body of my last email',
        'Send my latest emails',
        'Draft a reply to my latest email',
        'Mark my unread emails read',
        'Check my inbox and send it',
        'Do not read my recent emails',
        'No revises mis correos de hoy',
        'Check my inbox. Wait, stop.',
        '“Check my inbox”',
        'The email says check my inbox',
        'I read my latest email',
        'Recibí correos hoy.',
        'Tengo correos nuevos.',
        'If I ask you to check my inbox',
        'Can you access my inbox?',
        '¿Puedes enviar mi último correo?'
    ])('read_inbox_headers refuses an incomplete or unsupported request: %s', async (text) => {
        expect(inboxRequest(text)).toBeUndefined();
        await expect(
            setup(text).call('read_inbox_headers', { period: 'recent', unread: false, limit: 5 })
        ).rejects.toThrow(/^Not authorized/);
        expect(mocks.listConnectorHealth).not.toHaveBeenCalled();
        expect(mocks.readConnectorInbox).not.toHaveBeenCalled();
    });

    it('read_inbox_headers rejects every argument change before reading any source', async () => {
        const text = 'Show me the last 3 unread emails from yesterday';
        const { call, update } = setup(text);
        const args = inboxRequest(text)!;
        expect(args).toEqual({ period: 'yesterday', unread: true, limit: 3 });
        for (const params of [
            {},
            { ...args, period: 'recent' },
            { ...args, unread: false },
            { ...args, limit: 2 },
            { ...args, limit: 5 },
            { ...args, limit: '3' },
            { ...args, fromAddress: 'x@example.test' }
        ])
            await expect(call('read_inbox_headers', params)).rejects.toThrow(/^Not authorized/);
        await expect(
            call('read_mail_headers', { fromAddress: 'boss@example.com' })
        ).rejects.toThrow(/^Not authorized/);
        expect(update).not.toHaveBeenCalled();
        expect(mocks.listConnectorHealth).not.toHaveBeenCalled();
    });

    it('read_inbox_headers pins ready sources, applies one global newest limit and strips non-header data', async () => {
        const accounts = [
            mailAccount(),
            { ...mailAccount(), provider: 'microsoft', name: 'Outlook / Hotmail' }
        ];
        mocks.listConnectorHealth.mockResolvedValue([
            ...accounts,
            mailAccount('expired'),
            mailAccount('ready', ['calendar'])
        ]);
        const message = (day: number) => ({
            receivedAt: `2026-12-0${day}T00:00:00.000Z`,
            subject: `Header ${day} ${SECRET}`,
            fromAddress: 'private@example.test',
            body: 'not returned',
            id: 'm1'
        });
        mocks.readConnectorInbox
            .mockResolvedValueOnce({ complete: true, messages: [message(4), message(1)] })
            .mockResolvedValueOnce({ complete: true, messages: [message(3), message(2)] });
        const text = 'Show my latest 2 unread emails';
        const { call, cards } = setup(text);
        const result = await call('read_inbox_headers', inboxRequest(text)!);
        expect(mocks.readConnectorInbox).toHaveBeenCalledTimes(2);
        const asOf = mocks.readConnectorInbox.mock.calls[0][1].asOf;
        for (const [i, [, grant, signal]] of mocks.readConnectorInbox.mock.calls.entries()) {
            expect(grant).toEqual({
                provider: accounts[i].provider,
                accountId: accounts[i].accountId,
                operation: 'mail',
                period: 'recent',
                limit: 2,
                unread: true,
                asOf,
                expiresAt: new Date(Date.parse(asOf) + 60_000).toISOString()
            });
            expect(signal).toBeInstanceOf(AbortSignal);
        }
        expect(JSON.parse(result).mail).toEqual(
            accounts.map(({ name }, i) => ({
                source: name,
                complete: false,
                headers: [
                    {
                        subject: expect.stringMatching(`^Header ${4 - i} `),
                        receivedAt: message(4 - i).receivedAt
                    }
                ]
            }))
        );
        expect(result).not.toContain(SECRET);
        expect(cards).toEqual([{ name: 'mail', settled: [['done', 'Partial results']] }]);
        expect(mocks.readConnectorMail).not.toHaveBeenCalled();
    });

    it('read_inbox_headers keeps a full page of escaped subjects valid JSON', async () => {
        mocks.listConnectorHealth.mockResolvedValue([mailAccount()]);
        mocks.readConnectorInbox.mockResolvedValue({
            complete: true,
            messages: Array.from({ length: 20 }, () => ({
                subject: '\u0001'.repeat(100) + '"'.repeat(200),
                receivedAt: '2026-12-19T10:00:00.000Z'
            }))
        });
        const text = 'List my latest 20 emails';
        const result = await setup(text).call('read_inbox_headers', inboxRequest(text)!);
        expect(JSON.parse(result).mail[0].headers).toHaveLength(20);
        expect(result.length).toBeLessThanOrEqual(6_000);
    });

    it('read_mail_headers derives a narrow grant and returns scrubbed headers only', async () => {
        const ready = mailAccount();
        mocks.listConnectorHealth.mockResolvedValue([
            ready,
            mailAccount('expired'),
            mailAccount('ready', ['calendar'])
        ]);
        mocks.readConnectorMail.mockResolvedValue({
            complete: true,
            checkedAt: new Date().toISOString(),
            messages: [
                {
                    id: 'm1',
                    accountId: ready.accountId,
                    provider: 'google',
                    fromAddress: 'boss@example.com',
                    subject: `Key ${SECRET}`,
                    receivedAt: '2026-12-19T10:00:00.000Z'
                }
            ]
        });
        const { call, update } = setup('Check my email from Boss@Example.com.');
        const text = await call('read_mail_headers', { fromAddress: 'boss@example.com' });
        expect(mocks.readConnectorMail).toHaveBeenCalledTimes(1);
        const [, grant, signal] = mocks.readConnectorMail.mock.calls[0];
        expect(grant).toMatchObject({
            provider: 'google',
            accountId: ready.accountId,
            operation: 'mail',
            fromAddress: 'boss@example.com'
        });
        expect(Date.parse(grant.expiresAt) - Date.now()).toBeLessThanOrEqual(60_000);
        expect(Date.now() - Date.parse(grant.receivedAfter)).toBeGreaterThanOrEqual(7 * DAY);
        expect(Date.now() - Date.parse(grant.receivedAfter)).toBeLessThan(8 * DAY);
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(text).not.toContain(SECRET);
        expect(text).not.toContain('m1');
        expect(JSON.parse(text).mail[0]).toMatchObject({
            source: 'Google Workspace',
            complete: true,
            headers: [{ receivedAt: '2026-12-19T10:00:00.000Z' }]
        });
        expect(update).toHaveBeenCalledExactlyOnceWith({
            activity: 'Reading authorized mail headers'
        });
    });

    it('read_mail_headers reports connector failures without raw provider errors', async () => {
        mocks.listConnectorHealth.mockResolvedValue([mailAccount(), mailAccount()]);
        mocks.readConnectorMail
            .mockRejectedValueOnce(new ConnectorError('expired'))
            .mockRejectedValueOnce(new Error(`token ${SECRET} at /home/owner/.tars`));
        const { call } = setup('read messages from boss@example.com');
        const text = await call('read_mail_headers', { fromAddress: 'boss@example.com' });
        expect(JSON.parse(text).mail).toEqual([
            {
                source: 'Google Workspace',
                complete: false,
                error: new ConnectorError('expired').message
            },
            { source: 'Google Workspace', complete: false, error: 'Read failed.' }
        ]);
        expect(text).not.toContain('/home/owner');
    });

    it('list_skills lists invocable host skills by name and purpose without paths', async () => {
        const skill = (name: string, extra = '') => {
            mkdirSync(join(home, 'skills', name), { recursive: true });
            writeFileSync(
                join(home, 'skills', name, 'SKILL.md'),
                `---\nname: ${name}\ndescription: Does ${name} things.\n${extra}---\n\n# Body secret\n`
            );
        };
        skill('tars-ops');
        skill('hidden-skill', 'disable-model-invocation: true\n');
        const { call, update } = setup('what can you do');
        const text = await call('list_skills');
        expect(JSON.parse(text)).toEqual({
            skills: [{ name: 'tars-ops', description: 'Does tars-ops things.' }],
            truncated: false
        });
        expect(text).not.toContain(home);
        expect(text).not.toContain('Body secret');
        expect(update).toHaveBeenCalledExactlyOnceWith({ activity: 'Checking skills' });
    });

    it('list_workers returns name, state and update time only', async () => {
        const at = (minute: number) => `2026-12-20T10:${String(minute).padStart(2, '0')}:00.000Z`;
        const worker = (name: string, state: string, minute: number) => ({
            id: randomUUID(),
            name,
            emoji: '📚',
            state,
            scope: 'private scope',
            objective: 'sensitive objective',
            createdAt: at(0),
            updatedAt: at(minute)
        });
        const { call, update } = setup('what are my workers doing', async () => [
            worker('Research', 'running', 1),
            worker('Builder', 'completed', 5),
            worker('Gone', 'removed', 6),
            worker('New', 'registered', 7)
        ]);
        const text = await call('list_workers');
        expect(JSON.parse(text).workers).toEqual([
            { name: 'Builder', state: 'completed', updatedAt: at(5) },
            { name: 'Research', state: 'running', updatedAt: at(1) }
        ]);
        expect(text).not.toContain('objective');
        expect(update).toHaveBeenCalledExactlyOnceWith({ activity: 'Checking workers' });
    });

    it('settles one tool card per real read with a fixed outcome and nothing derived from data', async () => {
        openMemoryLedger(home).remember(
            { principal: 'owner', label: 'test' },
            { kind: 'preference', value: `Aisle seats ${SECRET}` }
        );
        mocks.listConnectorCalendar.mockResolvedValue({
            sources: [
                {
                    name: 'Google Workspace',
                    status: 'ready',
                    complete: false,
                    accountId: 'x',
                    operations: ['calendar']
                }
            ],
            events: []
        });
        mocks.listConnectorHealth.mockResolvedValue([]);
        const { call, cards } = setup('Show my mail from boss@example.com', async () => []);
        await call('search_memory', { query: 'aisle' });
        await call('search_memory', { query: 'nothing like this' });
        await call('upcoming_calendar', { days: 1 });
        await call('read_mail_headers', { fromAddress: 'boss@example.com' });
        await expect(call('read_mail_headers', { fromAddress: 'x@example.com' })).rejects.toThrow();
        await call('list_skills');
        await call('list_workers');
        expect(cards).toEqual([
            { name: 'memory', settled: [['done', 'Found results']] },
            { name: 'memory', settled: [['done', 'Nothing found']] },
            { name: 'calendar', settled: [['done', 'Reminders only']] },
            { name: 'mail', settled: [['done', 'No connected source']] },
            { name: 'mail', settled: [['failed', 'Not authorized']] },
            { name: 'skills', settled: [['done', 'Nothing found']] },
            { name: 'workers', settled: [['done', 'Nothing found']] }
        ]);
        const asked = setup('What meetings do I have today?');
        await asked.call('upcoming_calendar', { days: 1 });
        expect(asked.cards).toEqual([{ name: 'calendar', settled: [['done', 'Partial results']] }]);
    });

    it('fails the card on unexpected errors and leaves aborted reads to the gateway', async () => {
        mocks.handleAttention.mockRejectedValue(new Error(`ENOENT ${home}/data/tasks.json`));
        const failing = setup('agenda');
        await expect(failing.call('upcoming_calendar', { days: 1 })).rejects.toThrow();
        expect(failing.cards).toEqual([{ name: 'calendar', settled: [['failed', 'Unavailable']] }]);
        const hanging = setup('workers', () => new Promise(() => undefined));
        const pending = hanging.call('list_workers');
        hanging.controller.abort();
        await expect(pending).rejects.toThrow();
        expect(hanging.cards).toEqual([{ name: 'workers', settled: [] }]);
    });

    it('replaces unexpected failures with a fixed message', async () => {
        mocks.handleAttention.mockRejectedValue(new Error(`ENOENT ${home}/data/tasks.json`));
        await expect(setup('agenda').call('upcoming_calendar', { days: 1 })).rejects.toThrow(
            /^Calendar is unavailable\.$/
        );
        await expect(
            setup('hi', async () => [{ invalid: true }]).call('list_workers')
        ).rejects.toThrow(/^Worker status is unavailable\.$/);
    });

    it('does nothing after the turn is aborted and stops waiting when it aborts mid-read', async () => {
        const aborted = setup('my calendar');
        aborted.controller.abort();
        await expect(aborted.call('upcoming_calendar', { days: 1 })).rejects.toThrow();
        expect(mocks.handleAttention).not.toHaveBeenCalled();
        expect(aborted.update).not.toHaveBeenCalled();

        const hanging = setup('workers', () => new Promise(() => undefined));
        const pending = hanging.call('list_workers');
        hanging.controller.abort();
        await expect(pending).rejects.toThrow();
    });

    it('gives the main model the same reads without matching the owner’s words', async () => {
        const account = mailAccount();
        mocks.listConnectorHealth.mockResolvedValue([account]);
        mocks.readConnectorMail.mockResolvedValue({ complete: true, messages: [] });
        mocks.readConnectorInbox.mockResolvedValue({
            complete: true,
            messages: [{ subject: `Hi ${SECRET}`, receivedAt: '2026-12-19T10:00:00.000Z', id: 'm' }]
        });
        mocks.listConnectorCalendar.mockResolvedValue({ sources: [], events: [] });
        const tools = ownerReads(home);
        expect(tools.map(({ name }) => name)).toEqual([
            'upcoming_calendar',
            'read_mail_headers',
            'read_inbox_headers'
        ]);
        const read = async (name: string, args: unknown) =>
            JSON.stringify(await tools.find((tool) => tool.name === name)!.execute('c', args));
        expect(await read('upcoming_calendar', { days: 2 })).not.toContain('Not read');
        await read('read_mail_headers', { fromAddress: 'Boss@Example.com' });
        expect(mocks.readConnectorMail.mock.calls[0][1]).toMatchObject({
            accountId: account.accountId,
            fromAddress: 'boss@example.com'
        });
        const inbox = await read('read_inbox_headers', {
            period: 'today',
            unread: false,
            limit: 5
        });
        expect(inbox).toContain('Hi ');
        expect(inbox).not.toContain(SECRET);
    });
});

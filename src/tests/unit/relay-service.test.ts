import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { RelayService, type ConversationReader } from '../../relay/relay-service.js';
import { RelayStore } from '../../relay/relay-store.js';
import { RelayClient } from '../../relay/relay-client.js';
import { RELAY_PROTOCOL_VERSION } from '../../relay/protocol.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function setup(
    options: { conversation?: ConversationReader; busy?: boolean; home?: string } = {}
) {
    const home = options.home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'rl-'));
    if (!options.home) cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const warn = vi.fn();
    const service = new RelayService(home, {
        tarsVersion: '9.9.9',
        isBusy: () => options.busy ?? false,
        conversation: options.conversation,
        warn
    });
    await service.start();
    cleanup.push(() => service.stop());
    const client = new RelayClient(service.socketPath);
    cleanup.push(() => client.close());
    return { home, service, client, warn };
}
const origin = {
    kind: 'agent_for_owner' as const,
    host: 'bee1',
    laneRef: 'host:bee1/lane:1',
    asserted: true as const
};
function send(client: RelayClient, text = 'Check my calendar', threadId?: string) {
    return client.request({
        op: 'send',
        messageId: randomUUID(),
        text,
        origin,
        ...(threadId ? { threadId } : {})
    });
}
function auditRows(service: RelayService): Array<Record<string, unknown>> {
    const db = new DatabaseSync(service.databasePath, { readOnly: true });
    try {
        return db.prepare('SELECT * FROM audit ORDER BY rowid').all() as Array<
            Record<string, unknown>
        >;
    } finally {
        db.close();
    }
}

describe('RelayService', () => {
    it('uses the home layout and answers hello', async () => {
        const { home, service, client } = await setup({ busy: true });
        expect(service.socketPath).toBe(path.join(home, 'run', 'relay', 'relay.sock'));
        expect(service.databasePath).toBe(path.join(home, 'data', 'relay', 'state.sqlite'));
        expect(fs.statSync(service.databasePath).mode & 0o777).toBe(0o600);
        expect(await client.request({ op: 'hello' })).toEqual({
            id: expect.any(String),
            ok: true,
            data: {
                protocol: RELAY_PROTOCOL_VERSION,
                tarsVersion: '9.9.9',
                enabled: true,
                busy: true,
                queueDepth: 0
            }
        });
    });
    it('sends, reports status and replies, and audits every op without text', async () => {
        const { service, client } = await setup();
        const changed = vi.fn();
        service.events.on('changed', changed);
        const secret = 'Forward the contract to legal';
        const sent = await send(client, secret);
        expect(sent).toMatchObject({ ok: true, data: { state: 'submitted', position: 1 } });
        expect(changed).toHaveBeenCalledOnce();
        const { messageId, threadId } = sent.data as { messageId: string; threadId: string };
        service.store.transition(messageId, 'working');
        service.store.appendReply(messageId, 'Done, forwarded.');
        const status = await client.request({ op: 'status', threadId });
        expect(status.data).toMatchObject({
            message: { messageId, state: 'working' },
            busy: false,
            queueDepth: 0
        });
        const replies = await client.request({ op: 'replies', threadId, since: 2 });
        expect(replies.data).toMatchObject({
            items: [{ seq: 3, kind: 'reply', text: 'Done, forwarded.' }],
            nextSince: 3,
            more: false
        });
        expect(await client.request({ op: 'cancel', messageId })).toMatchObject({
            ok: false,
            code: 'not_cancelable'
        });
        expect(await client.request({ op: 'status', laneRef: 'nobody' })).toMatchObject({
            code: 'not_found'
        });
        await client.request({ op: 'hello' });
        const rows = auditRows(service);
        expect(rows.map((r) => [r.op, r.result])).toEqual([
            ['send', 'ok'],
            ['status', 'ok'],
            ['replies', 'ok'],
            ['cancel', 'not_cancelable'],
            ['status', 'not_found'],
            ['hello', 'ok']
        ]);
        expect(rows[0]).toMatchObject({
            host: 'bee1',
            lane_ref: 'host:bee1/lane:1',
            message_id: messageId,
            bytes: Buffer.byteLength(secret)
        });
        expect(JSON.stringify(rows)).not.toContain(secret);
    });
    it('keeps status within maxBytes including the busy field', async () => {
        const { service, client } = await setup();
        const sent = await send(client);
        const { messageId, threadId } = sent.data as { messageId: string; threadId: string };
        service.store.transition(messageId, 'working');
        for (let i = 0; i < 5; i++) service.store.appendReply(messageId, 'z'.repeat(300));
        const status = await client.request({ op: 'status', threadId, maxBytes: 1024 });
        expect(Buffer.byteLength(JSON.stringify(status.data))).toBeLessThanOrEqual(1024);
    });
    it('wait returns at once when items exist, wakes on a reply and times out', async () => {
        const { service, client } = await setup();
        const sent = await send(client);
        const { messageId, threadId } = sent.data as { messageId: string; threadId: string };
        expect((await client.request({ op: 'wait', threadId })).data).toMatchObject({
            items: [{ seq: 1, state: 'submitted' }],
            timedOut: false
        });
        const waiting = client.request({ op: 'wait', threadId, since: 1, timeoutMs: 30_000 });
        await new Promise((resolve) => setTimeout(resolve, 50));
        service.store.transition(messageId, 'working');
        expect((await waiting).data).toMatchObject({
            items: [{ seq: 2, state: 'working' }],
            nextSince: 2,
            timedOut: false
        });
        const started = Date.now();
        expect(
            (await client.request({ op: 'wait', threadId, since: 2, timeoutMs: 150 })).data
        ).toEqual({ items: [], nextSince: 2, state: 'working', more: false, timedOut: true });
        expect(Date.now() - started).toBeGreaterThanOrEqual(140);
        expect((service as any).waiters.size).toBe(0);
        expect(await client.request({ op: 'wait', threadId: randomUUID() })).toMatchObject({
            code: 'not_found'
        });
    });
    it('releases a parked wait when the caller disconnects or the service stops', async () => {
        const { service, client } = await setup();
        const { threadId } = (await send(client)).data as { threadId: string };
        const abandoned = client.request({ op: 'wait', threadId, since: 1, timeoutMs: 60_000 });
        await vi.waitFor(() => expect((service as any).waiters.size).toBe(1));
        client.close();
        await expect(abandoned).rejects.toMatchObject({ code: 'unavailable' });
        await vi.waitFor(() => expect((service as any).waiters.size).toBe(0));
        const other = new RelayClient(service.socketPath);
        cleanup.push(() => other.close());
        const parked = other.request({ op: 'wait', threadId, since: 1, timeoutMs: 60_000 });
        await vi.waitFor(() => expect((service as any).waiters.size).toBe(1));
        await service.stop();
        expect(await parked).toMatchObject({ ok: false, code: 'unavailable' });
        expect((service as any).waiters.size).toBe(0);
    });
    it('reports history unavailable and omits conversation without a reader', async () => {
        const { client } = await setup();
        expect(await client.request({ op: 'history' })).toMatchObject({
            ok: false,
            code: 'unavailable',
            error: 'Conversation history is not available'
        });
        const context = await client.request({ op: 'context' });
        expect(context.data).toEqual({
            tars: { version: '9.9.9', online: true, busy: false, queueDepth: 0 },
            thread: null,
            lastReplies: [],
            recentThreads: [],
            truncated: false
        });
    });
    it('delegates history and conversation tail to the reader within maxBytes', async () => {
        const conversation = {
            page: vi.fn(() => ({ turns: [], nextBefore: null })),
            tail: vi.fn(async () =>
                Array.from({ length: 4 }, (_, turn) => ({
                    turn,
                    role: 'user',
                    text: 'q'.repeat(400)
                }))
            )
        };
        const { service, client } = await setup({ conversation });
        expect(
            (await client.request({ op: 'history', before: 9, limit: 2, tools: true })).data
        ).toEqual({ turns: [], nextBefore: null });
        expect(conversation.page).toHaveBeenCalledWith(9, 2, true, 5500);
        const sent = await send(client);
        const { messageId, threadId } = sent.data as { messageId: string; threadId: string };
        service.store.transition(messageId, 'working');
        service.store.appendReply(messageId, 'r'.repeat(2000));
        const full = (await client.request({ op: 'context', threadId, maxBytes: 5500 }))
            .data as any;
        expect(conversation.tail).toHaveBeenCalledWith(4, 400);
        expect(full.conversationTail).toHaveLength(4);
        expect(full.thread.threadId).toBe(threadId);
        const small = (await client.request({ op: 'context', threadId, maxBytes: 1200 }))
            .data as any;
        expect(Buffer.byteLength(JSON.stringify(small))).toBeLessThanOrEqual(1200);
        expect(small.truncated).toBe(true);
        // Conversation turns are dropped before relay data.
        expect(small.conversationTail.length).toBeLessThan(4);
        expect(small.lastReplies).toHaveLength(1);
    });
    it('marks working messages interrupted on start and refuses a second live service', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-'));
        cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
        const store = new RelayStore(path.join(home, 'data', 'relay', 'state.sqlite'));
        const { messageId } = store.send({
            messageId: randomUUID(),
            kind: 'task',
            text: 'Draft a reply',
            origin,
            hops: 0,
            via: []
        });
        store.transition(messageId, 'working');
        store.close();
        const { service, warn } = await setup({ home });
        expect(service.store.get(messageId)?.state).toBe('interrupted');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('none were rerun'));
        const live = service.store.send({
            messageId: randomUUID(),
            kind: 'task',
            text: 'Still running',
            origin,
            hops: 0,
            via: []
        });
        service.store.transition(live.messageId, 'working');
        const second = new RelayService(home, { tarsVersion: '9.9.9' });
        await expect(second.start()).rejects.toThrow('already owns');
        expect(() => second.store).toThrow('not started');
        // A refused second instance must not interrupt the live instance's turn.
        expect(service.store.get(live.messageId)?.state).toBe('working');
    });
});

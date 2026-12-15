import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
    RelayStore,
    TRUNCATION_MARKER,
    splitText,
    type RelaySendInput
} from '../../relay/relay-store.js';
import { RelayError, RelayLimits } from '../../relay/protocol.js';

let root: string, file: string, store: RelayStore, clock: number;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-'));
    file = path.join(root, 'data', 'relay', 'state.sqlite');
    clock = Date.parse('2026-12-15T12:00:00.000Z');
    store = new RelayStore(file, { now: () => clock });
});
afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
});
function reopen() {
    store.close();
    store = new RelayStore(file, { now: () => clock });
}
function input(overrides: Partial<RelaySendInput> = {}, host = 'bee1'): RelaySendInput {
    return {
        messageId: randomUUID(),
        kind: 'task',
        text: 'Please summarise my inbox',
        origin: {
            kind: 'agent_for_owner',
            host,
            laneRef: `host:${host}/lane:1`,
            asserted: true
        },
        hops: 0,
        via: [],
        ...overrides
    };
}
function code(fn: () => unknown): string {
    try {
        fn();
    } catch (error) {
        if (error instanceof RelayError) return error.code;
        throw error;
    }
    throw new Error('expected a RelayError');
}
function finish(messageId: string) {
    store.transition(messageId, 'working');
    store.transition(messageId, 'completed');
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('RelayStore files', () => {
    it('creates a 0600 database in a 0700 directory with user_version 1', () => {
        expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        store.close();
        const db = new DatabaseSync(file);
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
        db.exec('PRAGMA user_version=2');
        db.close();
        expect(() => new RelayStore(file)).toThrow('Relay database requires a newer Tars');
        fs.rmSync(file);
        store = new RelayStore(file);
    });
    it('refuses a symlinked database file or directory', () => {
        const target = path.join(root, 'elsewhere.sqlite');
        fs.writeFileSync(target, '');
        const link = path.join(root, 'link.sqlite');
        fs.symlinkSync(target, link);
        expect(() => new RelayStore(link)).toThrow('symlink');
        fs.mkdirSync(path.join(root, 'real'));
        fs.symlinkSync(path.join(root, 'real'), path.join(root, 'linked'));
        expect(() => new RelayStore(path.join(root, 'linked', 'state.sqlite'))).toThrow(
            'directory is unsafe'
        );
    });
});

describe('RelayStore send', () => {
    it('is idempotent by messageId and rejects a different body as a conflict', () => {
        const request = input();
        const first = store.send(request);
        expect(first).toMatchObject({ state: 'submitted', position: 1 });
        expect(store.send(request)).toEqual(first);
        expect(store.send({ ...request, threadId: first.threadId })).toEqual(first);
        expect(code(() => store.send({ ...request, text: 'Something else' }))).toBe('conflict');
        expect(code(() => store.send({ ...request, threadId: randomUUID() }))).toBe('conflict');
        expect(code(() => store.send({ ...request, hops: 1 }))).toBe('conflict');
        reopen();
        expect(store.send(request)).toEqual(first);
        expect(store.queueDepth()).toBe(1);
        expect(store.replies(first.threadId, 0, 20, 5500).items).toHaveLength(1);
    });
    it('replays the current state of a message that already left the queue', () => {
        const request = input();
        const { messageId } = store.send(request);
        finish(messageId);
        expect(store.send(request)).toMatchObject({ state: 'completed', position: null });
    });
    it('creates a thread for an unknown threadId and appends to a known one', () => {
        const threadId = randomUUID();
        expect(store.send(input({ threadId })).threadId).toBe(threadId);
        const second = store.send(input({ threadId }));
        expect(second).toMatchObject({ threadId, position: 2 });
        expect(store.send(input()).threadId).not.toBe(threadId);
    });
    it('rejects hop, lineage and loop violations', () => {
        expect(code(() => store.send(input({ hops: RelayLimits.maxHops })))).toBe('rejected_hops');
        const deep = input();
        deep.origin = { ...deep.origin, lineage: RelayLimits.maxLineage };
        expect(code(() => store.send(deep))).toBe('rejected_lineage');
        expect(code(() => store.send(input({ via: ['stark/x', 'bee1/host:bee1/lane:1'] })))).toBe(
            'rejected_loop'
        );
        expect(store.send(input({ hops: 2, via: ['stark/lane:2'] })).state).toBe('submitted');
        expect(store.queueDepth()).toBe(1);
    });
    it('accepts and records an unattended origin', () => {
        const request = input();
        request.origin = { ...request.origin, unattended: true, lineage: 1 };
        const { messageId } = store.send(request);
        expect(store.get(messageId)?.origin).toMatchObject({ unattended: true, lineage: 1 });
    });
    it('caps the queue per host and in total', () => {
        for (let i = 0; i < RelayLimits.maxQueuedPerHost; i++) store.send(input());
        expect(code(() => store.send(input()))).toBe('rejected_queue');
        for (let i = 0; i < 3; i++) store.send(input({}, 'h2'));
        store.send(input({}, 'h3'));
        store.send(input({}, 'h3'));
        expect(store.queueDepth()).toBe(RelayLimits.maxQueued);
        expect(code(() => store.send(input({}, 'h4')))).toBe('rejected_queue');
        finish(store.nextSubmitted()!.message.messageId);
        expect(store.send(input({}, 'h4')).position).toBe(RelayLimits.maxQueued);
    });
    it('applies a sliding one-hour rate per host and globally', () => {
        for (let i = 0; i < RelayLimits.perHostPerHour; i++) {
            finish(store.send(input()).messageId);
            clock += 1000;
        }
        expect(code(() => store.send(input()))).toBe('rejected_rate');
        for (let i = 0; i < RelayLimits.globalPerHour - RelayLimits.perHostPerHour; i++)
            finish(store.send(input({}, 'h2')).messageId);
        expect(code(() => store.send(input({}, 'h3')))).toBe('rejected_rate');
        clock = Date.parse('2026-12-15T12:59:59.999Z');
        expect(code(() => store.send(input()))).toBe('rejected_rate');
        // The first bee1 message leaves the window one hour after it was sent.
        clock = Date.parse('2026-12-15T13:00:00.001Z');
        expect(store.send(input()).state).toBe('submitted');
        expect(code(() => store.send(input({}, 'h3')))).toBe('rejected_rate');
    });
});

describe('RelayStore state machine', () => {
    it('enforces STATE_TRANSITIONS and journals each state', () => {
        const { messageId, threadId } = store.send(input());
        expect(code(() => store.transition(messageId, 'completed'))).toBe('conflict');
        store.transition(messageId, 'working');
        expect(code(() => store.transition(messageId, 'working'))).toBe('conflict');
        expect(code(() => store.transition(messageId, 'canceled'))).toBe('conflict');
        store.transition(messageId, 'failed', 'model error');
        expect(store.get(messageId)).toMatchObject({ state: 'failed', reason: 'model error' });
        for (const state of ['working', 'completed', 'submitted'] as const)
            expect(code(() => store.transition(messageId, state))).toBe('conflict');
        const states = store.replies(threadId, 0, 20, 5500).items.map((i) => i.state);
        expect(states).toEqual(['submitted', 'working', 'failed']);
        expect(code(() => store.transition(randomUUID(), 'working'))).toBe('not_found');
    });
    it('cancels only submitted messages', () => {
        const a = store.send(input()),
            b = store.send(input());
        expect(store.cancel(a.messageId).state).toBe('canceled');
        expect(code(() => store.cancel(a.messageId))).toBe('not_cancelable');
        store.transition(b.messageId, 'working');
        expect(code(() => store.cancel(b.messageId))).toBe('not_cancelable');
        expect(code(() => store.cancel(randomUUID()))).toBe('not_found');
    });
    it('marks working messages interrupted on recovery and never resubmits them', () => {
        const working = store.send(input()),
            queued = store.send(input());
        store.transition(working.messageId, 'working');
        reopen();
        expect(store.recoverInterrupted()).toHaveLength(1);
        expect(store.get(working.messageId)?.state).toBe('interrupted');
        expect(store.nextSubmitted()?.message.messageId).toBe(queued.messageId);
        expect(store.recoverInterrupted()).toHaveLength(0);
        expect(code(() => store.transition(working.messageId, 'working'))).toBe('conflict');
    });
    it('returns the oldest submitted message with its text', () => {
        expect(store.nextSubmitted()).toBeNull();
        const first = store.send(input({ text: 'first' }));
        store.send(input({ text: 'second' }, 'h2'));
        expect(store.nextSubmitted()).toMatchObject({
            text: 'first',
            message: { messageId: first.messageId }
        });
    });
});

describe('RelayStore journal', () => {
    it('splits replies at character boundaries in order', () => {
        for (const text of [
            '😀'.repeat(3001),
            'a' + '漢字'.repeat(2500),
            'ab' + '👩‍👩‍👧'.repeat(700) + '"\n'.repeat(900)
        ]) {
            const { messageId, threadId } = store.send(input());
            store.transition(messageId, 'working');
            const items = store.appendReply(messageId, text);
            expect(items.length).toBeGreaterThan(1);
            for (const [index, item] of items.entries()) {
                expect(item).toMatchObject({ kind: 'reply', part: index + 1, parts: items.length });
                expect(Buffer.byteLength(item.text!, 'utf8')).toBeLessThanOrEqual(
                    RelayLimits.itemBytes
                );
                expect(item.text).not.toMatch(loneSurrogate);
            }
            expect(items.map((i) => i.text).join('') === text).toBe(true);
            const stored: string[] = [];
            let since = 0,
                page;
            do {
                page = store.replies(threadId, since, 20, 5500);
                expect(bytes(page)).toBeLessThanOrEqual(5500);
                for (const item of page.items) if (item.kind === 'reply') stored.push(item.text!);
                since = page.nextSince;
            } while (page.more);
            expect(stored.join('') === text).toBe(true);
            finish(store.send(input()).messageId);
        }
        expect(splitText('', 10)).toEqual([]);
        expect(splitText('abc😀', 4)).toEqual(['abc', '😀']);
    });
    it('keeps seq monotonic per thread across messages and restarts', () => {
        const first = store.send(input());
        const threadId = first.threadId;
        store.transition(first.messageId, 'working');
        store.appendReply(first.messageId, 'one');
        store.appendError(first.messageId, 'boom');
        reopen();
        store.transition(first.messageId, 'failed');
        const second = store.send(input({ threadId }));
        store.send(input({}, 'h2'));
        const seqs = store.replies(threadId, 0, 20, 5500).items.map((i) => i.seq);
        expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);
        expect(store.replies(threadId, 5, 20, 5500).items[0].messageId).toBe(second.messageId);
    });
    it('pages replies oldest first with since, limit, more and maxBytes', () => {
        const { messageId, threadId } = store.send(input());
        store.transition(messageId, 'working');
        for (let i = 0; i < 6; i++) store.appendReply(messageId, `reply ${i} ` + 'x'.repeat(300));
        const page = store.replies(threadId, 0, 3, 5500);
        expect(page.items.map((i) => i.seq)).toEqual([1, 2, 3]);
        expect(page).toMatchObject({ nextSince: 3, more: true, state: 'working' });
        const small = store.replies(threadId, page.nextSince, 20, 1000);
        expect(bytes(small)).toBeLessThanOrEqual(1000);
        expect(small.items.length).toBeGreaterThanOrEqual(1);
        expect(small.items.length).toBeLessThan(5);
        expect(small.more).toBe(true);
        for (const item of small.items) expect(item.text).not.toContain(TRUNCATION_MARKER);
        let since = small.nextSince,
            last;
        do {
            last = store.replies(threadId, since, 20, 1000);
            since = last.nextSince;
        } while (last.more);
        expect(since).toBe(8);
        expect(store.replies(threadId, 8, 20, 5500)).toEqual({
            items: [],
            nextSince: 8,
            state: 'working',
            more: false
        });
        expect(code(() => store.replies(randomUUID(), 0, 20, 5500))).toBe('not_found');
    });
    it('truncates only a single item that cannot fit the page alone', () => {
        const { messageId, threadId } = store.send(input());
        store.transition(messageId, 'working');
        store.appendReply(messageId, '漢'.repeat(1300));
        const page = store.replies(threadId, 2, 20, 512);
        expect(bytes(page)).toBeLessThanOrEqual(512);
        expect(page.items).toHaveLength(1);
        expect(page.items[0].text).toMatch(/^漢+…\[truncated/);
        expect(page.items[0].text!.endsWith(TRUNCATION_MARKER)).toBe(true);
        expect(page).toMatchObject({ nextSince: 3, more: false });
    });
    it('pages status newest first with before, resolving by thread, message and lane', () => {
        const a = store.send(input());
        store.transition(a.messageId, 'working');
        for (let i = 0; i < 6; i++) store.appendReply(a.messageId, `r${i}`);
        const page = store.status({ threadId: a.threadId, limit: 3, maxBytes: 5500 });
        expect(page.items.map((i) => i.seq)).toEqual([8, 7, 6]);
        expect(page).toMatchObject({
            message: { messageId: a.messageId, state: 'working' },
            thread: { threadId: a.threadId },
            nextBefore: 6,
            queueDepth: 0
        });
        expect(page.message).not.toHaveProperty('text');
        const older = store.status({ threadId: a.threadId, before: 6, limit: 10, maxBytes: 5500 });
        expect(older.items.map((i) => i.seq)).toEqual([5, 4, 3, 2, 1]);
        expect(older.nextBefore).toBeNull();
        const b = store.send(input({}, 'h2'));
        expect(store.status({ messageId: a.messageId, limit: 1, maxBytes: 5500 }).thread).toEqual({
            threadId: a.threadId
        });
        expect(
            store.status({ laneRef: 'host:bee1/lane:1', limit: 1, maxBytes: 5500 }).thread.threadId
        ).toBe(a.threadId);
        expect(store.status({ limit: 1, maxBytes: 5500 }).thread.threadId).toBe(b.threadId);
        expect(store.status({ limit: 5, maxBytes: 5500 }).queueDepth).toBe(1);
        expect(code(() => store.status({ laneRef: 'nobody', limit: 1, maxBytes: 5500 }))).toBe(
            'not_found'
        );
        expect(
            code(() => store.status({ messageId: randomUUID(), limit: 1, maxBytes: 5500 }))
        ).toBe('not_found');
    });
    it('reports not_found for status on an empty store', () => {
        expect(code(() => store.status({ limit: 5, maxBytes: 5500 }))).toBe('not_found');
    });
});

describe('RelayStore context', () => {
    function populate() {
        const threads: string[] = [];
        for (let t = 0; t < 7; t++) {
            const { messageId, threadId } = store.send(input());
            store.transition(messageId, 'working');
            store.appendReply(messageId, `thread ${t} ` + '說'.repeat(900));
            store.transition(messageId, 'completed');
            threads.push(threadId);
            clock += 1000;
        }
        const current = threads[3];
        for (let i = 0; i < 4; i++) {
            const { messageId } = store.send(input({ threadId: current }));
            store.transition(messageId, 'working');
            store.appendReply(messageId, `follow ${i} ` + 'y'.repeat(800));
            store.transition(messageId, 'completed');
            clock += 1000;
        }
        return { threads, current };
    }
    it('returns thread, last replies cut to 600 chars and up to 5 other host threads', () => {
        const { current } = populate();
        const context = store.context({ threadId: current, maxBytes: 64 * 1024 });
        expect(context.thread?.threadId).toBe(current);
        expect(context.thread?.messages).toHaveLength(5);
        expect(context.thread?.messages[0]).not.toHaveProperty('text');
        expect(context.lastReplies.map((r) => r.text.slice(0, 8))).toEqual([
            'follow 1',
            'follow 2',
            'follow 3'
        ]);
        for (const reply of context.lastReplies)
            expect(Array.from(reply.text).length).toBeLessThanOrEqual(601);
        expect(context.recentThreads).toHaveLength(5);
        expect(context.recentThreads.map((t) => t.threadId)).not.toContain(current);
        expect(context.recentThreads[0]).toMatchObject({ lastState: 'completed' });
        expect(context.truncated).toBe(false);
    });
    it('resolves the latest thread for a lane and never exceeds maxBytes', () => {
        const { current } = populate();
        expect(
            store.context({ laneRef: 'host:bee1/lane:1', maxBytes: 5500 }).thread?.threadId
        ).toBe(current);
        const full = bytes(store.context({ threadId: current, maxBytes: 64 * 1024 }));
        for (const maxBytes of [256, 400, 1000, 2000, 4096, 5500]) {
            const context = store.context({ threadId: current, maxBytes });
            expect(bytes(context)).toBeLessThanOrEqual(maxBytes);
            expect(context.truncated).toBe(full > maxBytes);
        }
        expect(store.context({ threadId: current, maxBytes: 1000 })).toEqual(
            store.context({ threadId: current, maxBytes: 1000 })
        );
        expect(code(() => store.context({ threadId: randomUUID(), maxBytes: 5500 }))).toBe(
            'not_found'
        );
    });
    it('returns an empty context when no thread exists', () => {
        expect(store.context({ maxBytes: 4096 })).toEqual({
            thread: null,
            lastReplies: [],
            recentThreads: [],
            truncated: false
        });
    });
});

describe('RelayStore hooks and audit', () => {
    it('fires change listeners after writes only', () => {
        let calls = 0;
        const off = store.onChange(() => calls++);
        const { messageId, threadId } = store.send(input());
        store.transition(messageId, 'working');
        store.appendReply(messageId, 'hi');
        store.appendError(messageId, 'oops');
        expect(calls).toBe(4);
        store.replies(threadId, 0, 20, 5500);
        store.status({ limit: 5, maxBytes: 5500 });
        store.audit('status', { result: 'ok' });
        expect(() => store.transition(messageId, 'submitted')).toThrow();
        expect(calls).toBe(4);
        off();
        store.transition(messageId, 'completed');
        expect(calls).toBe(4);
    });
    it('records ids, results and byte counts without message text', () => {
        const secret = 'top secret body text';
        const { messageId } = store.send(input({ text: secret }));
        store.audit('send', {
            host: 'bee1',
            laneRef: 'host:bee1/lane:1',
            messageId,
            result: 'ok',
            bytes: secret.length
        });
        store.close();
        const db = new DatabaseSync(file);
        const rows = db.prepare('SELECT * FROM audit').all();
        db.close();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            op: 'send',
            host: 'bee1',
            lane_ref: 'host:bee1/lane:1',
            message_id: messageId,
            result: 'ok',
            bytes: 20
        });
        expect(JSON.stringify(rows)).not.toContain(secret);
        store = new RelayStore(file);
    });
});

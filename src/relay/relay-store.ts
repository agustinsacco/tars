import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
    Origin,
    RelayError,
    RelayLimits,
    RelayMessage,
    STATE_TRANSITIONS,
    ThreadItem,
    type MessageState,
    type RelayOperation
} from './protocol.js';

export type RelaySendInput = Omit<Extract<RelayOperation, { op: 'send' }>, 'op'>;
export interface RelaySendResult {
    messageId: string;
    threadId: string;
    state: MessageState;
    /** 1-based place in the submitted queue; null once the message left the queue. */
    position: number | null;
}
export interface RelayRepliesPage {
    items: ThreadItem[];
    nextSince: number;
    state: MessageState;
    more: boolean;
}
export interface RelayStatusPage {
    message: RelayMessage;
    thread: { threadId: string };
    /** Newest first. */
    items: ThreadItem[];
    nextBefore: number | null;
    queueDepth: number;
}
export interface RelayContextMessage {
    messageId: string;
    state: MessageState;
    sentAt: string;
    origin: { host: string; laneRef: string };
}
export interface RelayContextReply {
    seq: number;
    messageId: string;
    text: string;
    at: string;
}
export interface RelayContextThread {
    threadId: string;
    lastState: MessageState;
    updatedAt: string;
}
export interface RelayContext {
    /** Messages oldest first. */
    thread: { threadId: string; messages: RelayContextMessage[] } | null;
    /** Oldest first. */
    lastReplies: RelayContextReply[];
    /** Newest first; never includes `thread`. */
    recentThreads: RelayContextThread[];
    truncated: boolean;
}
export interface RelayAuditFields {
    host?: string;
    laneRef?: string;
    messageId?: string;
    result: string;
    bytes?: number;
}
export interface RelayStoreOptions {
    /** Clock in epoch milliseconds; injectable for the rate-window tests. */
    now?: () => number;
}

export const TRUNCATION_MARKER = '…[truncated, read with a larger maxBytes]';
const CONTEXT_REPLY_CHARS = 600;
const CONTEXT_MESSAGES = 20;
const CONTEXT_REPLIES = 3;
const CONTEXT_THREADS = 5;
const HOUR_MS = 60 * 60 * 1000;

const BodyRow = z.object({ body: z.string() });
const Count = z.object({ count: z.number() });
function parseBody<T>(schema: z.ZodType<T>, row: unknown): T {
    return schema.parse(JSON.parse(BodyRow.parse(row).body));
}
function jsonBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Splits text into parts whose JSON-escaped form is at most `maxBytes` UTF-8 bytes. JSON escaping
 * is never smaller than raw UTF-8, so each part also fits `maxBytes` raw bytes, and one stored item
 * always fits a default-size page. Splits only between code points, so no character is corrupted.
 */
export function splitText(text: string, maxBytes: number): string[] {
    const parts: string[] = [];
    let current = '',
        size = 0;
    for (const char of text) {
        const bytes = jsonBytes(char) - 2;
        if (size + bytes > maxBytes && current) {
            parts.push(current);
            current = '';
            size = 0;
        }
        current += char;
        size += bytes;
    }
    if (current) parts.push(current);
    return parts;
}

function cutChars(text: string, maxChars: number): string {
    const chars = Array.from(text);
    return chars.length <= maxChars ? text : chars.slice(0, maxChars).join('') + '…';
}

/**
 * Packs whole items, in order, into the largest page whose serialized result fits `maxBytes`.
 * At least one item is always returned when any exists: if the first item alone is too large, its
 * text is cut at a code point boundary and marked.
 */
function packPage<T extends { text?: string }>(
    items: T[],
    hasMoreBeyond: boolean,
    maxBytes: number,
    build: (page: T[], more: boolean) => unknown
): { page: T[]; more: boolean } {
    const fits = (page: T[], more: boolean) => jsonBytes(build(page, more)) <= maxBytes;
    let count = 0;
    while (count < items.length) {
        const next = count + 1;
        if (!fits(items.slice(0, next), next < items.length || hasMoreBeyond)) break;
        count = next;
    }
    if (count > 0 || items.length === 0) {
        const more = count < items.length || hasMoreBeyond;
        return { page: items.slice(0, count), more };
    }
    const first = items[0],
        more = items.length > 1 || hasMoreBeyond;
    const chars = Array.from(first.text ?? '');
    const withChars = (n: number): T => ({
        ...first,
        text: chars.slice(0, n).join('') + TRUNCATION_MARKER
    });
    let low = 0,
        high = chars.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (fits([withChars(mid)], more)) low = mid;
        else high = mid - 1;
    }
    return { page: [withChars(low)], more };
}

/**
 * Deterministically trims a context object until its JSON fits `maxBytes`. Oldest entries go
 * first, in this order: conversation turns, recent threads, replies, then thread messages.
 */
export function fitContext<T extends RelayContext & { conversationTail?: unknown[] }>(
    value: T,
    maxBytes: number
): T {
    const result = {
        ...value,
        thread: value.thread ? { ...value.thread, messages: [...value.thread.messages] } : null,
        lastReplies: [...value.lastReplies],
        recentThreads: [...value.recentThreads],
        ...(value.conversationTail ? { conversationTail: [...value.conversationTail] } : {})
    } as T;
    while (jsonBytes(result) > maxBytes) {
        result.truncated = true;
        if (jsonBytes(result) <= maxBytes) break;
        if (result.conversationTail?.length) result.conversationTail.shift();
        else if (result.recentThreads.length) result.recentThreads.pop();
        else if (result.lastReplies.length) result.lastReplies.shift();
        else if (result.thread?.messages.length) result.thread.messages.shift();
        else break;
    }
    return result;
}

/**
 * Durable relay journal: messages, per-thread items and an audit trail. Own SQLite file, separate
 * from the worker database, so either can be rolled back without the other.
 */
export class RelayStore {
    private readonly db: DatabaseSync;
    private readonly now: () => number;
    private readonly listeners = new Set<() => void>();
    constructor(filename: string, options: RelayStoreOptions = {}) {
        this.now = options.now ?? Date.now;
        const directory = path.dirname(filename);
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const stat = fs.lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink())
            throw new Error('Relay database directory is unsafe');
        fs.chmodSync(directory, 0o700);
        if (fs.existsSync(filename) && fs.lstatSync(filename).isSymbolicLink())
            throw new Error('Relay database cannot be a symlink');
        this.db = new DatabaseSync(filename);
        fs.chmodSync(filename, 0o600);
        this.db.exec(
            'PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;'
        );
        const version = z
            .object({ user_version: z.number() })
            .parse(this.db.prepare('PRAGMA user_version').get()).user_version;
        if (version > 1) {
            this.db.close();
            throw new Error('Relay database requires a newer Tars');
        }
        this.db.exec(`BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, host TEXT NOT NULL, lane_ref TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id), host TEXT NOT NULL, lane_ref TEXT NOT NULL, state TEXT NOT NULL, sent_at TEXT NOT NULL, request TEXT NOT NULL, text TEXT NOT NULL, body TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS messages_state ON messages(state);
            CREATE INDEX IF NOT EXISTS messages_sent_at ON messages(sent_at);
            CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id);
            CREATE INDEX IF NOT EXISTS messages_lane ON messages(lane_ref);
            CREATE INDEX IF NOT EXISTS messages_host ON messages(host);
            CREATE TABLE IF NOT EXISTS items(thread_id TEXT NOT NULL REFERENCES threads(id), seq INTEGER NOT NULL, message_id TEXT NOT NULL REFERENCES messages(id), kind TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(thread_id, seq));
            CREATE TABLE IF NOT EXISTS audit(at TEXT NOT NULL, op TEXT NOT NULL, host TEXT, lane_ref TEXT, message_id TEXT, result TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0);
            PRAGMA user_version=1; COMMIT;`);
        for (const suffix of ['-wal', '-shm'])
            if (fs.existsSync(filename + suffix)) fs.chmodSync(filename + suffix, 0o600);
    }
    close(): void {
        this.listeners.clear();
        this.db.close();
    }
    /** Called after every committed write to messages or items. Returns an unsubscribe function. */
    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    private changed(): void {
        for (const listener of [...this.listeners]) {
            try {
                listener();
            } catch {
                // A listener failure must not report a committed write as failed.
            }
        }
    }
    private transaction<T>(fn: () => T): T {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            this.db.exec('COMMIT');
            return result;
        } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }
    private iso(offsetMs = 0): string {
        return new Date(this.now() - offsetMs).toISOString();
    }
    private count(sql: string, ...params: string[]): number {
        return Count.parse(this.db.prepare(sql).get(...params)).count;
    }

    send(input: RelaySendInput): RelaySendResult {
        const origin = Origin.parse(input.origin);
        const request = JSON.stringify({
            kind: input.kind,
            text: input.text,
            origin,
            hops: input.hops,
            via: input.via
        });
        const result = this.transaction((): RelaySendResult & { inserted: boolean } => {
            const existing = this.db
                .prepare('SELECT request, body FROM messages WHERE id=?')
                .get(input.messageId);
            if (existing) {
                const message = parseBody(RelayMessage, existing);
                if (
                    existing.request !== request ||
                    (input.threadId !== undefined && input.threadId !== message.threadId)
                )
                    throw new RelayError(
                        'conflict',
                        'Message ID already used with a different body'
                    );
                return { ...this.receipt(message), inserted: false };
            }
            if (input.hops >= RelayLimits.maxHops)
                throw new RelayError(
                    'rejected_hops',
                    `Hop limit reached (${input.hops} >= ${RelayLimits.maxHops})`
                );
            if ((origin.lineage ?? 0) >= RelayLimits.maxLineage)
                throw new RelayError(
                    'rejected_lineage',
                    `Lineage limit reached (${origin.lineage} >= ${RelayLimits.maxLineage})`
                );
            if (input.via.includes(`${origin.host}/${origin.laneRef}`))
                throw new RelayError('rejected_loop', 'Origin already appears in the via chain');
            const queued = "SELECT count(*) AS count FROM messages WHERE state='submitted'";
            if (this.count(queued) >= RelayLimits.maxQueued)
                throw new RelayError('rejected_queue', 'Relay queue is full');
            if (this.count(`${queued} AND host=?`, origin.host) >= RelayLimits.maxQueuedPerHost)
                throw new RelayError('rejected_queue', 'Relay queue is full for this host');
            const recent = 'SELECT count(*) AS count FROM messages WHERE sent_at>?',
                since = this.iso(HOUR_MS);
            if (
                this.count(`${recent} AND host=?`, since, origin.host) >= RelayLimits.perHostPerHour
            )
                throw new RelayError('rejected_rate', 'Hourly relay limit reached for this host');
            if (this.count(recent, since) >= RelayLimits.globalPerHour)
                throw new RelayError('rejected_rate', 'Hourly relay limit reached');
            const now = this.iso(),
                threadId = input.threadId ?? randomUUID();
            this.db
                .prepare(
                    'INSERT OR IGNORE INTO threads(id, host, lane_ref, created_at, updated_at) VALUES(?,?,?,?,?)'
                )
                .run(threadId, origin.host, origin.laneRef, now, now);
            const message = RelayMessage.parse({
                messageId: input.messageId,
                threadId,
                kind: input.kind,
                state: 'submitted',
                origin,
                hops: input.hops,
                via: input.via,
                textBytes: Buffer.byteLength(input.text, 'utf8'),
                sentAt: now,
                updatedAt: now
            });
            this.db
                .prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?)')
                .run(
                    message.messageId,
                    threadId,
                    origin.host,
                    origin.laneRef,
                    'submitted',
                    now,
                    request,
                    input.text,
                    JSON.stringify(message)
                );
            this.appendItem(threadId, {
                messageId: message.messageId,
                kind: 'state',
                state: 'submitted'
            });
            return { ...this.receipt(message), inserted: true };
        });
        const { inserted, ...receipt } = result;
        if (inserted) this.changed();
        return receipt;
    }
    private receipt(message: RelayMessage): RelaySendResult {
        let position: number | null = null;
        if (message.state === 'submitted')
            position = this.count(
                "SELECT count(*) AS count FROM messages WHERE state='submitted' AND rowid<=(SELECT rowid FROM messages WHERE id=?)",
                message.messageId
            );
        return {
            messageId: message.messageId,
            threadId: message.threadId,
            state: message.state,
            position
        };
    }
    private appendItem(threadId: string, item: Omit<ThreadItem, 'seq' | 'at'>): ThreadItem {
        const at = this.iso();
        const { seq } = z
            .object({ seq: z.number() })
            .parse(
                this.db
                    .prepare(
                        'UPDATE threads SET last_seq=last_seq+1, updated_at=? WHERE id=? RETURNING last_seq AS seq'
                    )
                    .get(at, threadId)
            );
        const record = ThreadItem.parse({ seq, ...item, at });
        this.db
            .prepare('INSERT INTO items VALUES(?,?,?,?,?)')
            .run(threadId, seq, record.messageId, record.kind, JSON.stringify(record));
        return record;
    }

    get(messageId: string): RelayMessage | null {
        const row = this.db.prepare('SELECT body FROM messages WHERE id=?').get(messageId);
        return row ? parseBody(RelayMessage, row) : null;
    }
    private require(messageId: string): RelayMessage {
        const message = this.get(messageId);
        if (!message) throw new RelayError('not_found', 'Unknown relay message');
        return message;
    }
    /** Oldest submitted message and its text, for the dispatcher. */
    nextSubmitted(): { message: RelayMessage; text: string } | null {
        const row = this.db
            .prepare(
                "SELECT body, text FROM messages WHERE state='submitted' ORDER BY rowid LIMIT 1"
            )
            .get();
        if (!row) return null;
        return { message: parseBody(RelayMessage, row), text: z.string().parse(row.text) };
    }
    queueDepth(): number {
        return this.count("SELECT count(*) AS count FROM messages WHERE state='submitted'");
    }
    transition(messageId: string, state: MessageState, reason?: string): RelayMessage {
        const message = this.transaction(() => this.changeState(messageId, state, reason));
        this.changed();
        return message;
    }
    private changeState(messageId: string, state: MessageState, reason?: string): RelayMessage {
        const message = this.require(messageId);
        if (!STATE_TRANSITIONS[message.state].includes(state))
            throw new RelayError(
                'conflict',
                `Illegal relay state transition ${message.state} -> ${state}`
            );
        const updated = RelayMessage.parse({
            ...message,
            state,
            updatedAt: this.iso(),
            ...(reason === undefined ? {} : { reason })
        });
        this.db
            .prepare('UPDATE messages SET state=?, body=? WHERE id=?')
            .run(state, JSON.stringify(updated), messageId);
        this.appendItem(updated.threadId, { messageId, kind: 'state', state });
        return updated;
    }
    cancel(messageId: string): RelayMessage {
        const message = this.transaction(() => {
            if (this.require(messageId).state !== 'submitted')
                throw new RelayError('not_cancelable', 'Only a submitted message can be canceled');
            return this.changeState(messageId, 'canceled', 'Canceled by the sender');
        });
        this.changed();
        return message;
    }
    /** A turn interrupted by a restart may already have acted (sent mail). Never rerun it. */
    recoverInterrupted(): RelayMessage[] {
        const recovered = this.transaction(() =>
            this.db
                .prepare("SELECT id FROM messages WHERE state='working' ORDER BY rowid")
                .all()
                .map((row) =>
                    this.changeState(
                        z.object({ id: z.string() }).parse(row).id,
                        'interrupted',
                        'Tars restarted during this turn; not rerun'
                    )
                )
        );
        if (recovered.length) this.changed();
        return recovered;
    }
    appendReply(messageId: string, text: string): ThreadItem[] {
        const parts = splitText(text, RelayLimits.itemBytes);
        if (!parts.length) return [];
        const items = this.transaction(() => {
            const { threadId } = this.require(messageId);
            return parts.map((part, index) =>
                this.appendItem(threadId, {
                    messageId,
                    kind: 'reply',
                    part: index + 1,
                    parts: parts.length,
                    text: part
                })
            );
        });
        this.changed();
        return items;
    }
    appendError(messageId: string, text: string): ThreadItem {
        const item = this.transaction(() => {
            const { threadId } = this.require(messageId);
            const [first = ''] = splitText(text, RelayLimits.itemBytes);
            return this.appendItem(threadId, { messageId, kind: 'error', text: first });
        });
        this.changed();
        return item;
    }

    private threadExists(threadId: string): boolean {
        return !!this.db.prepare('SELECT 1 FROM threads WHERE id=?').get(threadId);
    }
    private latestMessage(threadId: string): RelayMessage {
        const row = this.db
            .prepare('SELECT body FROM messages WHERE thread_id=? ORDER BY rowid DESC LIMIT 1')
            .get(threadId);
        if (!row) throw new RelayError('not_found', 'Unknown relay thread');
        return parseBody(RelayMessage, row);
    }
    private items(sql: string, ...params: (string | number)[]): ThreadItem[] {
        return this.db
            .prepare(sql)
            .all(...params)
            .map((row) => parseBody(ThreadItem, row));
    }
    /** Oldest first, whole items only, never more than `maxBytes` serialized. */
    replies(threadId: string, since: number, limit: number, maxBytes: number): RelayRepliesPage {
        if (!this.threadExists(threadId)) throw new RelayError('not_found', 'Unknown relay thread');
        const state = this.latestMessage(threadId).state;
        const rows = this.items(
            'SELECT body FROM items WHERE thread_id=? AND seq>? ORDER BY seq LIMIT ?',
            threadId,
            since,
            limit + 1
        );
        const build = (items: ThreadItem[], more: boolean): RelayRepliesPage => ({
            items,
            nextSince: items.length ? items[items.length - 1].seq : since,
            state,
            more
        });
        const { page, more } = packPage(rows.slice(0, limit), rows.length > limit, maxBytes, build);
        return build(page, more);
    }
    private resolveThread(input: {
        threadId?: string;
        messageId?: string;
        laneRef?: string;
    }): string | null {
        if (input.threadId) return this.threadExists(input.threadId) ? input.threadId : null;
        if (input.messageId) return this.get(input.messageId)?.threadId ?? null;
        const row = input.laneRef
            ? this.db
                  .prepare(
                      'SELECT thread_id FROM messages WHERE lane_ref=? ORDER BY rowid DESC LIMIT 1'
                  )
                  .get(input.laneRef)
            : this.db.prepare('SELECT thread_id FROM messages ORDER BY rowid DESC LIMIT 1').get();
        return row ? z.object({ thread_id: z.string() }).parse(row).thread_id : null;
    }
    status(input: {
        threadId?: string;
        messageId?: string;
        laneRef?: string;
        before?: number;
        limit: number;
        maxBytes: number;
    }): RelayStatusPage {
        const threadId = this.resolveThread(input);
        if (!threadId) throw new RelayError('not_found', 'No relay thread found');
        const message = this.latestMessage(threadId),
            queueDepth = this.queueDepth();
        const rows = this.items(
            'SELECT body FROM items WHERE thread_id=? AND seq<? ORDER BY seq DESC LIMIT ?',
            threadId,
            input.before ?? Number.MAX_SAFE_INTEGER,
            input.limit + 1
        );
        const build = (items: ThreadItem[], more: boolean): RelayStatusPage => ({
            message,
            thread: { threadId },
            items,
            nextBefore: more && items.length ? items[items.length - 1].seq : null,
            queueDepth
        });
        const { page, more } = packPage(
            rows.slice(0, input.limit),
            rows.length > input.limit,
            input.maxBytes,
            build
        );
        return build(page, more);
    }
    context(input: {
        threadId?: string;
        laneRef?: string;
        host?: string;
        maxBytes: number;
    }): RelayContext {
        if (input.threadId && !this.threadExists(input.threadId))
            throw new RelayError('not_found', 'Unknown relay thread');
        const threadId = this.resolveThread({ threadId: input.threadId, laneRef: input.laneRef });
        let truncated = false;
        let thread: RelayContext['thread'] = null;
        let lastReplies: RelayContextReply[] = [];
        let host = input.host;
        if (threadId) {
            const messages = this.db
                .prepare('SELECT body FROM messages WHERE thread_id=? ORDER BY rowid DESC LIMIT ?')
                .all(threadId, CONTEXT_MESSAGES + 1)
                .map((row) => parseBody(RelayMessage, row));
            if (messages.length > CONTEXT_MESSAGES) {
                truncated = true;
                messages.length = CONTEXT_MESSAGES;
            }
            thread = {
                threadId,
                messages: messages.reverse().map((m) => ({
                    messageId: m.messageId,
                    state: m.state,
                    sentAt: m.sentAt,
                    origin: { host: m.origin.host, laneRef: m.origin.laneRef }
                }))
            };
            lastReplies = this.items(
                "SELECT body FROM items WHERE thread_id=? AND kind='reply' ORDER BY seq DESC LIMIT ?",
                threadId,
                CONTEXT_REPLIES
            )
                .reverse()
                .map((item) => ({
                    seq: item.seq,
                    messageId: item.messageId,
                    text: cutChars(item.text ?? '', CONTEXT_REPLY_CHARS),
                    at: item.at
                }));
            host ??= this.latestMessage(threadId).origin.host;
        }
        const recentThreads = host
            ? this.db
                  .prepare(
                      'SELECT t.id AS id, t.updated_at AS updated_at FROM threads t WHERE t.id IN (SELECT thread_id FROM messages WHERE host=?) AND t.id<>? ORDER BY t.updated_at DESC, t.rowid DESC LIMIT ?'
                  )
                  .all(host, threadId ?? '', CONTEXT_THREADS)
                  .map((row) => {
                      const parsed = z
                          .object({ id: z.string(), updated_at: z.string() })
                          .parse(row);
                      return {
                          threadId: parsed.id,
                          lastState: this.latestMessage(parsed.id).state,
                          updatedAt: parsed.updated_at
                      };
                  })
            : [];
        return fitContext({ thread, lastReplies, recentThreads, truncated }, input.maxBytes);
    }

    /** Ids, results and byte counts only. Message text is never written here. */
    audit(op: string, fields: RelayAuditFields): void {
        this.db
            .prepare('INSERT INTO audit VALUES(?,?,?,?,?,?,?)')
            .run(
                this.iso(),
                op,
                fields.host ?? null,
                fields.laneRef ?? null,
                fields.messageId ?? null,
                fields.result,
                fields.bytes ?? 0
            );
    }
}

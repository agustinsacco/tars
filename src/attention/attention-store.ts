import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DLPService } from '../utils/dlp-service.js';

const SEND_LEASE_MS = 5 * 60_000;
const SEND_ATTEMPTS = 5;

export type InboxAction = 'approve' | 'decline' | 'dismiss';

export interface AttentionItem {
    id: string;
    title: string;
    detail: string;
    at: string;
    requiresApproval?: boolean;
    expiresAt?: string;
}

export interface AttentionNotice extends AttentionItem {
    destination?: 'discord';
    availableAt?: string;
    digest?: boolean;
    task?: { id: string; revision: string };
}

export interface Delivery {
    id: string;
    title: string;
    detail: string;
    destination: 'discord';
    digest: number;
    expiresAt: string | null;
    taskId: string | null;
    taskRevision: string | null;
}

export interface InboxItem {
    id: string;
    title: string;
    detail: string;
    at: string;
    state: string;
    actions: InboxAction[];
    reminder?: boolean;
}

interface InboxRow extends Omit<InboxItem, 'actions' | 'reminder'> {
    reminder?: number;
    expiresAt: string | null;
    deliveryState: string | null;
    taskId: string | null;
    taskRevision: string | null;
}

export interface AttentionQuietHours {
    enabled: boolean;
    zone?: string;
}

export interface DreamEvidence {
    id: string;
    at: string;
    source: string;
    principal: 'owner' | 'assistant' | 'relay' | 'worker' | 'unknown';
    text: string;
}

interface Occurrence {
    state: 'running' | 'settled';
    projection: string | null;
}

export function withAttentionStore<T>(home: string, run: (store: AttentionStore) => T): T {
    const directory = path.join(home, 'data');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const filename = path.join(directory, 'attention.db');
    closeSync(openSync(filename, 'a', 0o600));
    const db = new DatabaseSync(filename);
    try {
        db.exec(
            'PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON'
        );
        const store = new AttentionStore(db);
        if (db.prepare('PRAGMA user_version').get()?.user_version === 0) {
            store.transaction(() => {
                db.exec(`
                    CREATE TABLE IF NOT EXISTS attention_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                    CREATE TABLE IF NOT EXISTS inbox (
                        id TEXT PRIMARY KEY, title TEXT NOT NULL, detail TEXT NOT NULL,
                        at TEXT NOT NULL, available_at TEXT NOT NULL, state TEXT NOT NULL,
                        expires_at TEXT, deferred_task_id TEXT, deferred_task_revision TEXT
                    );
                    CREATE TABLE IF NOT EXISTS delivery (
                        id TEXT PRIMARY KEY REFERENCES inbox(id), destination TEXT NOT NULL,
                        state TEXT NOT NULL, due_at TEXT NOT NULL, digest INTEGER NOT NULL,
                        task_id TEXT, task_revision TEXT, attempts INTEGER NOT NULL DEFAULT 0,
                        lease_until TEXT, lease_token TEXT, reason TEXT, receipt TEXT
                    );
                    CREATE INDEX IF NOT EXISTS delivery_due ON delivery(state, due_at);
                    CREATE TABLE IF NOT EXISTS occurrence (
                        id TEXT PRIMARY KEY, state TEXT NOT NULL, projection TEXT
                    );
                    CREATE TABLE IF NOT EXISTS dream_evidence (
                        id TEXT PRIMARY KEY, at TEXT NOT NULL, source TEXT NOT NULL,
                        principal TEXT NOT NULL, text TEXT NOT NULL, processed INTEGER NOT NULL DEFAULT 0
                    );
                    CREATE INDEX IF NOT EXISTS dream_pending ON dream_evidence(processed, at, id);
                    PRAGMA user_version = 1;
                `);
            });
        }
        return run(store);
    } finally {
        db.close();
    }
}

export class AttentionStore {
    public constructor(private readonly db: DatabaseSync) {}

    public transaction<T>(run: () => T): T {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result = run();
            this.db.exec('COMMIT');
            return result;
        } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }

    public getState(key: string): unknown {
        const row = this.db.prepare('SELECT value FROM attention_state WHERE key = ?').get(key);
        return row ? (JSON.parse(String(row.value)) as unknown) : undefined;
    }

    public setState(key: string, value: unknown): void {
        this.db
            .prepare(
                `INSERT INTO attention_state (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`
            )
            .run(key, JSON.stringify(value));
    }

    /** Call inside the same transaction as the producer's outcome or checkpoint. */
    public addNotice(notice: AttentionNotice): void {
        const availableAt = notice.availableAt ?? notice.at;
        const inserted = this.db
            .prepare(
                `INSERT INTO inbox
            (id, title, detail, at, available_at, state, expires_at, deferred_task_id, deferred_task_revision)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO NOTHING`
            )
            .run(
                notice.id,
                DLPService.scrubTextOrJson(notice.title),
                DLPService.scrubTextOrJson(notice.detail),
                notice.at,
                availableAt,
                notice.requiresApproval ? 'needs-approval' : 'delivered',
                notice.expiresAt ?? null,
                (notice.digest ? notice.task?.id : undefined) ?? null,
                (notice.digest ? notice.task?.revision : undefined) ?? null
            );
        if (!inserted.changes || !notice.destination) return;
        this.db
            .prepare(
                `INSERT INTO delivery
            (id, destination, state, due_at, digest, task_id, task_revision)
            VALUES (?, ?, 'pending', ?, ?, ?, ?)`
            )
            .run(
                notice.id,
                notice.destination,
                availableAt,
                Number(notice.digest ?? false),
                notice.task?.id ?? null,
                notice.task?.revision ?? null
            );
    }

    public listInbox(now: Date, taskRevisions?: ReadonlyMap<string, string>): InboxItem[] {
        const rows = this.db
            .prepare(
                `SELECT i.id, i.title, i.detail, i.at, i.state,
            i.expires_at AS expiresAt, d.state AS deliveryState,
            i.deferred_task_id AS taskId, i.deferred_task_revision AS taskRevision,
            json_extract(o.projection, '$.reminder') AS reminder
            FROM inbox i LEFT JOIN delivery d ON d.id = i.id
            LEFT JOIN occurrence o ON o.id = i.id AND o.state = 'settled'
            WHERE i.available_at <= ? AND i.state <> 'dismissed'
            ORDER BY i.at DESC, i.id DESC`
            )
            .all(now.toISOString()) as unknown as InboxRow[];
        return rows
            .filter(
                (row) =>
                    !row.taskId ||
                    row.deliveryState === 'delivered' ||
                    taskRevisions?.get(row.taskId) === row.taskRevision
            )
            .map((row) => this.projectInbox(row, now));
    }

    public actOnInbox(id: string, action: InboxAction, now: Date): InboxItem {
        return this.transaction(() => {
            const row = this.db
                .prepare(
                    `SELECT i.id, i.title, i.detail, i.at, i.state,
                i.expires_at AS expiresAt, d.state AS deliveryState
                FROM inbox i LEFT JOIN delivery d ON d.id = i.id
                WHERE i.id = ? AND i.available_at <= ?`
                )
                .get(id, now.toISOString()) as unknown as InboxRow | undefined;
            if (!row) throw new Error('Unknown inbox item');
            const state =
                action === 'approve' ? 'approved' : action === 'decline' ? 'declined' : 'dismissed';
            if (row.state === state) return this.projectInbox(row, now);
            if (!this.projectInbox(row, now).actions.includes(action)) {
                throw new Error('Inbox action is not available for this item');
            }
            this.db.prepare('UPDATE inbox SET state = ? WHERE id = ?').run(state, id);
            if (action === 'dismiss' || action === 'decline') {
                this.suppressDelivery(id, 'Inbox item closed by owner');
                if (row.deliveryState === 'pending') row.deliveryState = 'suppressed';
            }
            return this.projectInbox({ ...row, state }, now);
        });
    }

    private projectInbox(row: InboxRow, now: Date): InboxItem {
        let { state } = row;
        if (state === 'needs-approval' && row.expiresAt && row.expiresAt <= now.toISOString())
            state = 'expired';
        if (state === 'delivered' && row.deliveryState === 'unknown') state = 'delivery-unknown';
        if (state === 'delivered' && row.deliveryState === 'failed') state = 'delivery-failed';
        const actions: InboxAction[] =
            state === 'needs-approval'
                ? ['approve', 'decline']
                : state === 'dismissed'
                  ? []
                  : ['dismiss'];
        return {
            id: row.id,
            title: row.title,
            detail: row.detail,
            at: row.at,
            state,
            actions,
            ...(row.reminder === 1 && { reminder: true })
        };
    }

    public occurrence(id: string): Occurrence | undefined {
        return this.db.prepare('SELECT state, projection FROM occurrence WHERE id = ?').get(id) as
            Occurrence | undefined;
    }

    public beginOccurrence(id: string): void {
        this.db.prepare("INSERT INTO occurrence (id, state) VALUES (?, 'running')").run(id);
    }

    public deferOccurrence(id: string): void {
        this.db.prepare("DELETE FROM occurrence WHERE id = ? AND state = 'running'").run(id);
    }

    public settleOccurrence(id: string, projection: unknown): void {
        this.db
            .prepare(
                `INSERT INTO occurrence (id, state, projection) VALUES (?, 'settled', ?)
            ON CONFLICT(id) DO UPDATE SET state = 'settled', projection = excluded.projection`
            )
            .run(id, JSON.stringify(projection));
    }

    public recoverDeliveries(now: Date): void {
        this.db
            .prepare(
                `UPDATE delivery SET state = 'unknown', reason = 'Dispatch lease expired without a receipt',
            lease_until = NULL, lease_token = NULL WHERE state = 'sending' AND lease_until <= ?`
            )
            .run(now.toISOString());
    }

    public dueDeliveries(now: Date): Delivery[] {
        return this.db
            .prepare(
                `SELECT d.id, i.title, i.detail, d.destination, d.digest,
            i.expires_at AS expiresAt, d.task_id AS taskId, d.task_revision AS taskRevision
            FROM delivery d JOIN inbox i ON i.id = d.id
            WHERE d.state = 'pending' AND d.due_at <= ? ORDER BY d.due_at, d.id LIMIT 100`
            )
            .all(now.toISOString()) as unknown as Delivery[];
    }

    public suppressDelivery(id: string, reason: string): void {
        this.db
            .prepare(
                "UPDATE delivery SET state = 'suppressed', reason = ? WHERE id = ? AND state = 'pending'"
            )
            .run(reason, id);
    }

    public claimDeliveries(ids: readonly string[], now: Date): { token: string; ids: string[] } {
        return this.transaction(() => {
            const token = randomUUID();
            const claim = this.db
                .prepare(`UPDATE delivery SET state = 'sending', attempts = attempts + 1,
                lease_until = ?, lease_token = ? WHERE id = ? AND state = 'pending' AND due_at <= ?`);
            const until = new Date(now.getTime() + SEND_LEASE_MS).toISOString();
            return {
                token,
                ids: ids.filter((id) =>
                    Boolean(claim.run(until, token, id, now.toISOString()).changes)
                )
            };
        });
    }

    public settleDeliveries(
        token: string,
        state: 'delivered' | 'not-sent' | 'unknown',
        now: Date,
        detail?: string
    ): void {
        if (state === 'not-sent') {
            this.db
                .prepare(
                    `UPDATE delivery SET state = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END,
                due_at = strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || (1 << (attempts - 1)) || ' minutes'),
                reason = ?, lease_until = NULL, lease_token = NULL WHERE state = 'sending' AND lease_token = ?`
                )
                .run(SEND_ATTEMPTS, now.toISOString(), detail ?? null, token);
        } else {
            this.db
                .prepare(
                    `UPDATE delivery SET state = ?, receipt = ?, reason = ?,
                lease_until = NULL, lease_token = NULL WHERE state = 'sending' AND lease_token = ?`
                )
                .run(
                    state,
                    state === 'delivered' ? (detail ?? null) : null,
                    state === 'unknown' ? (detail ?? null) : null,
                    token
                );
        }
    }

    public addDreamEvidence(evidence: DreamEvidence): void {
        this.db
            .prepare(
                `INSERT INTO dream_evidence (id, at, source, principal, text)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`
            )
            .run(evidence.id, evidence.at, evidence.source, evidence.principal, evidence.text);
    }

    public pendingDreamEvidence(now: Date): DreamEvidence[] {
        return this.db
            .prepare(
                `SELECT id, at, source, principal, text FROM dream_evidence
            WHERE processed = 0 AND at <= ? ORDER BY at, id LIMIT 100`
            )
            .all(now.toISOString()) as unknown as DreamEvidence[];
    }

    public markDreamProcessed(ids: readonly string[]): void {
        const mark = this.db.prepare(
            "UPDATE dream_evidence SET processed = 1, text = '' WHERE id = ?"
        );
        for (const id of ids) mark.run(id);
    }
}

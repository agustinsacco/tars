import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { GatewayError } from './gateway-types.js';
import type { CoreMetrics } from './gateway-types.js';

/** Why a tap on the voice button did not start voice. These have no session to belong to. */
const VOICE_REFUSALS = ['voice_client', 'voice_check', 'voice_busy', 'voice_engine'] as const;
const clientEvent = z.strictObject({
    id: z.string().uuid(),
    turnId: z.string().uuid().optional(),
    event: z.enum([
        'playback',
        'capture',
        'transcription',
        'interruption',
        'quality',
        'delegate',
        'overrun',
        'audio_backlog',
        'audio_recovered',
        'capture_gap',
        'ack_gap',
        'playback_pending',
        'playback_prepare',
        'playback_wait',
        'playback_fallback',
        'playback_web',
        'playback_native',
        'playback_drained',
        'playback_estimated',
        'playback_failed',
        'playback_cancel_speech',
        'playback_cancel_superseded',
        'playback_cancel_skipped',
        'playback_cancel_muted',
        'playback_cancel_interrupt',
        'playback_cancel_overlap',
        'playback_cancel_session',
        'playback_cancel_work',
        'playback_cancel_empty',
        'playback_end',
        'mic_ready',
        'overlap',
        'speech_to_ready',
        'speech_to_answer',
        'noise_ignored',
        'echo_skipped',
        'reply',
        'speech',
        'roundtrip',
        'jitter',
        'stream_ready',
        'disconnect',
        'drop',
        ...VOICE_REFUSALS
    ]),
    ms: z.number().int().min(0).max(3600000).optional(),
    count: z.number().int().min(0).max(10000000).optional(),
    rating: z.number().int().min(1).max(5).optional()
});
export type CoreStage =
    | 'waiting'
    | 'acquired'
    | 'context'
    | 'tool_start'
    | 'tool_end'
    | 'retry'
    | 'recall'
    | 'direct'
    | 'live_plan'
    | 'live_capabilities'
    | 'live_answer'
    | 'live_escalate'
    | 'live_clarify'
    | 'live_blocked'
    | 'live_invalid'
    | 'live_no_call'
    | 'live_bad_call'
    | 'live_need_detail'
    | 'live_scope_mismatch'
    | 'live_inference_error'
    | 'live_unverified'
    | 'first_text';
type Source = 'core' | 'gateway' | 'engine' | 'device';
type EventName =
    | CoreStage
    | z.infer<typeof clientEvent>['event']
    | 'queued'
    | 'running'
    | 'done'
    | 'cancelled'
    | 'failed'
    | 'timeout'
    | 'revoked'
    | 'shutdown'
    | 'cancel'
    | 'start'
    | 'frame'
    | 'failure'
    | 'stop'
    | 'usage';
type Measures = {
    ms?: number;
    seq?: number;
    count?: number;
    rating?: number;
    turnId?: string;
    tool?: string;
};
const tools = new Set([
    'upcoming_calendar',
    'search_memory',
    'read_mail_headers',
    'read_inbox_headers',
    'list_skills',
    'list_workers'
]);
const retention = 7 * 86400000;
const capacity = 50000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const pathFor = (home: string) => join(home, 'data', 'gateway', 'diagnostics.sqlite');

function read(db: DatabaseSync, device?: string, trace?: string, limit = 200) {
    const conditions = ['at >= ?'];
    const values: (string | number)[] = [Date.now() - retention];
    if (device) {
        conditions.push('device=?');
        values.push(digest(device));
    }
    if (trace) {
        conditions.push('(id=? OR linked=?)');
        values.push(trace, trace);
    }
    return db
        .prepare(
            `SELECT at,id,source,event,linked AS turnId,ms,seq,count,rating,tool,mode,firstTextMs,inputTokens,cachedTokens,outputTokens,toolCalls FROM events WHERE ${conditions.join(' AND ')} ORDER BY n DESC LIMIT ?`
        )
        .all(...values, limit);
}

export function readDiagnostics(home: string, trace?: string, limit = 200) {
    const file = pathFor(home);
    if (!existsSync(file)) return [];
    if (!lstatSync(file).isFile()) throw Error('Unsafe diagnostics file');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        return read(db, undefined, trace, limit);
    } finally {
        db.close();
    }
}

/** Numeric samples only. No prompt, caption, error message, arbitrary metadata or tool arguments. */
export class Diagnostics {
    private db?: DatabaseSync;
    private readonly rates = new Map<string, { at: number; count: number }>();
    private warned = false;
    constructor(
        home: string,
        private readonly warn: () => void = () => {}
    ) {
        const file = pathFor(home);
        try {
            const dir = join(home, 'data', 'gateway');
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            const parent = lstatSync(dir);
            if (!parent.isDirectory() || (process.getuid && parent.uid !== process.getuid()))
                throw Error();
            const stat = lstatSync(file, { throwIfNoEntry: false });
            if (
                stat &&
                (!stat.isFile() ||
                    stat.nlink !== 1 ||
                    (process.getuid && stat.uid !== process.getuid()))
            )
                throw Error();
            const db = (this.db = new DatabaseSync(file));
            chmodSync(file, 0o600);
            db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
                CREATE TABLE IF NOT EXISTS events(n INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER,device TEXT,id TEXT,source TEXT,event TEXT,linked TEXT,ms INTEGER,seq INTEGER,count INTEGER,rating INTEGER,tool TEXT,mode TEXT,firstTextMs INTEGER,inputTokens INTEGER,cachedTokens INTEGER,outputTokens INTEGER,toolCalls INTEGER);
                CREATE INDEX IF NOT EXISTS traces ON events(device,id); CREATE INDEX IF NOT EXISTS device_events ON events(device,n);
                CREATE TRIGGER IF NOT EXISTS bounded AFTER INSERT ON events WHEN NEW.n % 100=0 BEGIN
                DELETE FROM events WHERE n <= NEW.n-${capacity}; DELETE FROM events WHERE at < NEW.at-${retention}; END;
                CREATE INDEX IF NOT EXISTS expiry ON events(at);`);
            db.prepare('DELETE FROM events WHERE at < ?').run(Date.now() - retention);
        } catch {
            this.close();
            this.report();
        }
    }
    private report() {
        if (!this.warned) {
            this.warned = true;
            this.warn();
        }
    }
    close() {
        this.db?.close();
        this.db = undefined;
    }
    record(
        device: string,
        id: string,
        source: Source,
        event: EventName,
        data: Measures = {},
        usage?: CoreMetrics
    ) {
        if (!this.db) return;
        // Gateway callers can choose legacy non-UUID IDs. Never persist those verbatim.
        const key = z.string().uuid().safeParse(id).success ? id : digest(id);
        try {
            this.db
                .prepare('INSERT INTO events VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
                .run(
                    Date.now(),
                    digest(device),
                    key,
                    source,
                    event,
                    data.turnId ?? null,
                    data.ms == null ? null : Math.round(data.ms),
                    data.seq ?? null,
                    data.count ?? null,
                    data.rating ?? null,
                    data.tool && tools.has(data.tool) ? data.tool : null,
                    usage?.mode ?? null,
                    usage?.firstTextMs ?? null,
                    usage?.inputTokens ?? null,
                    usage?.cachedTokens ?? null,
                    usage?.outputTokens ?? null,
                    usage?.toolCalls ?? null
                );
        } catch {
            this.report();
        }
    }
    handle(device: string, method: string, body: unknown) {
        if (!this.db) throw new GatewayError(503, 'Diagnostics are unavailable.');
        if (method === 'GET') return { events: read(this.db, device, undefined, 300) };
        if (method !== 'POST') throw new GatewayError(405, 'Method not allowed');
        const search = z
            .strictObject({ trace: z.string().regex(/^(?:[a-f0-9]{16}|[a-f0-9-]{36})$/i) })
            .safeParse(body);
        if (search.success) return { events: read(this.db, device, search.data.trace, 500) };
        const sample = clientEvent.safeParse(body);
        if (!sample.success) throw new GatewayError(400, 'Invalid sample');
        const now = Date.now();
        let rate = this.rates.get(device);
        if (!rate || now - rate.at >= 60000) {
            rate = { at: now, count: 0 };
            this.rates.set(device, rate);
        }
        if (++rate.count > 120) throw new GatewayError(429, 'Too many samples');
        const { id, event, ...data } = sample.data;
        if (
            !(VOICE_REFUSALS as readonly string[]).includes(event) &&
            !this.db
                .prepare(
                    "SELECT 1 FROM events WHERE device=? AND id=? AND source IN ('engine','gateway') AND at>=? LIMIT 1"
                )
                .get(digest(device), id, now - retention)
        )
            throw new GatewayError(404, 'Trace not found');
        this.record(device, id, 'device', event, data);
        return { ok: true };
    }
}

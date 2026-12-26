import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
    createDeviceToken,
    createInviteCode,
    createPairingSecret,
    deviceLookup,
    digestsEqual,
    formatFingerprint,
    hostProof,
    normalizeInviteCode,
    randomId,
    randomKey,
    sha256Hex
} from './gateway-secrets.js';
import {
    MAX_TOOL_ACTIVITY,
    TOOL_ACTIVITY_LABELS,
    isToolActivityName,
    isToolActivitySummary,
    type RecentMessage,
    type ToolActivity
} from './gateway-types.js';
import type { SavedNote } from '../memory/ledger.js';

export const TURN_STATES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const;
export type TurnState = (typeof TURN_STATES)[number];
export type PairingState = 'pending' | 'approved' | 'declined' | 'claimed';

export const INVITE_TTL_MS = 2 * 60 * 1000;
export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const MAX_PENDING_PAIRINGS = 5;
const LAST_SEEN_RESOLUTION_MS = 60 * 1000;
export const TRUSTED_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SCHEMA_VERSION = 4;
/** Earlier completed shared messages offered as ephemeral context, and their length bound. */
export const MAX_RECENT_MESSAGES = 6;
export const MAX_RECENT_MESSAGE_CHARS = 1000;
const MAX_TOOL_ELAPSED_MS = 24 * 60 * 60 * 1000;
const ACTIVE_DEVICE = 'revoked_at IS NULL AND (trusted_host IS NULL OR created_at > ?)';

export interface GatewayDevice {
    id: string;
    name: string;
    createdAt: string;
    lastSeenAt: string | null;
}
export interface PendingPairing {
    id: string;
    name: string;
    createdAt: string;
    expiresAt: string;
}
export interface PairingInvite {
    /** Displayed as `XXXX-XXXX`; single use, valid until `expiresAt`. */
    code: string;
    expiresAt: string;
    fingerprint: string;
}
export type ClaimResult =
    | { kind: 'pending' }
    | { kind: 'issued'; token: string; deviceId: string }
    | { kind: 'not_found' }
    | { kind: 'declined' }
    | { kind: 'expired' }
    | { kind: 'claimed' };
export interface StoredTurn {
    id: string;
    deviceId: string;
    isPrivate: boolean;
    requestMac: string;
    state: TurnState;
    /** Reply for done turns, a plain notice for failed ones. Always null for private turns. */
    result: string | null;
}
export interface HistoryMessage {
    id: string;
    role: 'user' | 'assistant';
    text: string;
    at: string;
    files?: { name: string; mime: string }[];
    /** Tool cards of the turn, on its last message only. */
    tools?: ToolActivity[];
    /** Surface that sent the turn, when it was not typed in the app. */
    origin?: string;
    /** Host or terminal that sent it, when it was not the owner. */
    from?: string;
    /** On the owner's message, when the turn ended without a reply. */
    outcome?: 'failed' | 'cancelled';
    /** Memories the turn saved without asking, on its last message only. */
    saved?: SavedRef[];
}
/** Only a reference: the ledger keeps the words, so forgetting a memory clears them here too. */
export type SavedRef = Pick<SavedNote, 'id' | 'revision'>;
/** Settled tool card as stored. */
export type StoredToolActivity = Omit<ToolActivity, 'state' | 'label'> & {
    label?: string;
    state: Exclude<ToolActivity['state'], 'running'>;
};
/** Owner of turns that did not come from a paired device. Never listed and never usable. */
export const HOST_DEVICE_ID = 'host';
export interface HistoricalPiMessage {
    id: string;
    role: HistoryMessage['role'];
    text: string;
    at: number;
    turnEndsAt: number;
}
export interface HistoricalPiImportCounts {
    overlap: number;
    duplicates: number;
    eligible: number;
}
export interface GatewayStoreOptions {
    now?: () => number;
}

const Meta = z.object({ value: z.string() });
const Count = z.object({ count: z.number() });
const DataVersion = z.object({ data_version: z.number() });
const DeviceRow = z.object({
    id: z.string(),
    name: z.string(),
    created_at: z.number(),
    last_seen_at: z.number().nullable()
});
const TokenHashRow = z.object({ token_hash: z.string() });
const PairingRow = z.object({
    id: z.string(),
    secret_hash: z.string(),
    name: z.string(),
    state: z.enum(['pending', 'approved', 'declined', 'claimed']),
    created_at: z.number(),
    expires_at: z.number()
});
const TurnRow = z.object({
    id: z.string(),
    device_id: z.string(),
    private: z.number(),
    request_mac: z.string(),
    state: z.enum(TURN_STATES),
    result: z.string().nullable()
});
const MessageFiles = z.array(z.object({ name: z.string(), mime: z.string() }));
const MessageRow = z.object({
    id: z.string(),
    role: z.enum(['user', 'assistant']),
    text: z.string(),
    at: z.number(),
    files: z.string().nullable(),
    tools: z.string().nullable(),
    source: z.string().nullable(),
    sender: z.string().nullable(),
    outcome: z.enum(['failed', 'cancelled']).nullable(),
    saved: z.string().nullable()
});
const SavedRefs = z.array(z.object({ id: z.string(), revision: z.number() }));
/** An unreadable row loses its notes, never the history around it. */
function readSaved(json: string): SavedRef[] | undefined {
    try {
        return SavedRefs.parse(JSON.parse(json));
    } catch {
        return undefined;
    }
}
const RecentRow = z.object({ role: z.enum(['user', 'assistant']), text: z.string() });
const StoredTools = z
    .array(
        z.strictObject({
            name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
            label: z.string().min(1).max(64).optional(),
            state: z.enum(['done', 'failed', 'cancelled']),
            elapsedMs: z.number().int().min(0).max(MAX_TOOL_ELAPSED_MS),
            summary: z.string().max(80).optional(),
            detail: z.string().max(200).optional(),
            preview: z.string().max(200).optional()
        })
    )
    .min(1)
    .max(MAX_TOOL_ACTIVITY);

type StoredTool = z.infer<typeof StoredTools>[number];

function storedTool({ label, ...tool }: StoredToolActivity): StoredTool {
    if (/^read_(?:mail|inbox)_headers$/.test(tool.name)) return { ...tool, name: 'mail' };
    return isToolActivityName(tool.name) ? tool : { ...tool, label };
}

/**
 * The same cards for TARS 1.66, which drops a whole row when one card is not one of its own. It uses
 * the mail card to keep subjects out of later prompts, so a rollback must still find that card. In a
 * mixed turn only the mail card is kept, without its summary: 1.66 then never treats it as current.
 */
function legacyTools(cards: readonly StoredTool[]): StoredTool[] {
    const known = cards.length <= 12 && cards.every(({ name }) => isToolActivityName(name));
    return (known ? cards : cards.filter(({ name }) => name === 'mail').slice(0, 12)).map(
        ({ name, state, elapsedMs, summary }) => ({
            name,
            state,
            elapsedMs,
            ...(known && isToolActivitySummary(summary) && { summary })
        })
    );
}

/** The cards of one turn. Turns from TARS 1.66 have only the older row. */
const cardsOf = (turn: string): string =>
    `COALESCE((SELECT cards FROM turn_cards WHERE turn_cards.turn_id=${turn}), (SELECT tools FROM turn_tools WHERE turn_tools.turn_id=${turn}))`;

/** Tolerates a corrupt or foreign row by omitting its cards, never failing history. */
function readTools(json: string | null): ToolActivity[] | undefined {
    if (!json) return undefined;
    let value: unknown;
    try {
        value = JSON.parse(json);
    } catch {
        return undefined;
    }
    const parsed = StoredTools.safeParse(value);
    return parsed.success
        ? parsed.data.map((tool) => ({
              ...tool,
              label: isToolActivityName(tool.name)
                  ? TOOL_ACTIVITY_LABELS[tool.name]
                  : (tool.label ?? tool.name)
          }))
        : undefined;
}

function boundText(text: string, max: number): string {
    if (text.length <= max) return text;
    return Array.from(text.slice(0, max * 2))
        .slice(0, max)
        .join('');
}

function databaseVersion(db: DatabaseSync): number {
    return z.object({ user_version: z.number() }).parse(db.prepare('PRAGMA user_version').get())
        .user_version;
}

function planHistoricalPiImport(
    db: DatabaseSync | undefined,
    version: number,
    messages: readonly HistoricalPiMessage[]
): { counts: HistoricalPiImportCounts; pending: HistoricalPiMessage[] } {
    // Pi has no turn provenance. Do not guess a match from content: fence the entire period in
    // which the gateway could have written to Pi, even if the first admission was private.
    const cutoff = db
        ? z
              .object({ first: z.number().int().nonnegative().nullable() })
              .parse(db.prepare('SELECT MIN(created_at) AS first FROM turns').get()).first
        : null;
    const existingTurn = db?.prepare('SELECT 1 FROM turns WHERE id=?');
    const existingImport =
        version >= 4 ? db?.prepare('SELECT 1 FROM imported_pi_messages WHERE id=?') : undefined;
    const counts = { overlap: 0, duplicates: 0, eligible: 0 };
    const pending: HistoricalPiMessage[] = [];
    const seen = new Set<string>();
    for (const message of messages) {
        if (cutoff !== null && message.turnEndsAt >= cutoff) counts.overlap++;
        else if (
            seen.has(message.id) ||
            existingImport?.get(message.id) ||
            existingTurn?.get(message.id.split('.')[0])
        )
            counts.duplicates++;
        else {
            seen.add(message.id);
            pending.push(message);
            counts.eligible++;
        }
    }
    return { counts, pending };
}

export function gatewayDatabasePath(home: string): string {
    return path.join(home, 'data', 'gateway', 'gateway.sqlite');
}

function iso(ms: number): string {
    return new Date(ms).toISOString();
}

function toDevice(row: unknown): GatewayDevice {
    const device = DeviceRow.parse(row);
    return {
        id: device.id,
        name: device.name,
        createdAt: iso(device.created_at),
        lastSeenAt: device.last_seen_at === null ? null : iso(device.last_seen_at)
    };
}

/**
 * Durable gateway state: host keys, invitations, pairings, enrolled devices, turns and the shared
 * (non-private) conversation history. Owner-only SQLite file, 0600 in a 0700 directory. The
 * supervisor and owner-local CLI open the same file; SQLite locking serializes their writes.
 */
export class GatewayStore {
    private readonly db: DatabaseSync;
    private readonly now: () => number;
    constructor(filename: string, options: GatewayStoreOptions = {}) {
        this.now = options.now ?? Date.now;
        const directory = path.dirname(filename);
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const stat = fs.lstatSync(directory);
        if (
            !stat.isDirectory() ||
            stat.isSymbolicLink() ||
            (process.getuid && stat.uid !== process.getuid())
        )
            throw new Error('Gateway database directory is unsafe');
        fs.chmodSync(directory, 0o700);
        if (fs.existsSync(filename) && fs.lstatSync(filename).isSymbolicLink())
            throw new Error('Gateway database cannot be a symlink');
        this.db = new DatabaseSync(filename);
        fs.chmodSync(filename, 0o600);
        // SQLite's built-in lower() only handles ASCII.
        this.db.function('unicode_lower', (value) =>
            typeof value === 'string' ? value.toLowerCase() : null
        );
        this.db.exec(
            'PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;'
        );
        const version = databaseVersion(this.db);
        if (version > SCHEMA_VERSION) {
            this.db.close();
            throw new Error('Gateway database requires a newer Tars');
        }
        this.transaction(() => {
            this.db
                .exec(`CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS invites(code_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER, trusted_host TEXT);
            CREATE TABLE IF NOT EXISTS pairings(id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','approved','declined','claimed')), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, device_id TEXT REFERENCES devices(id));
            CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id), private INTEGER NOT NULL CHECK(private IN (0,1)), request_mac TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','running','done','failed','cancelled')), result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS turns_active ON turns(state) WHERE state IN ('queued','running');
            CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, turn_id TEXT NOT NULL REFERENCES turns(id), role TEXT NOT NULL CHECK(role IN ('user','assistant')), text TEXT NOT NULL, at INTEGER NOT NULL, files TEXT);
            CREATE TABLE IF NOT EXISTS imported_pi_messages(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('user','assistant')), text TEXT NOT NULL, at INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS messages_time ON messages(at,seq);
            CREATE INDEX IF NOT EXISTS imported_pi_messages_time ON imported_pi_messages(at,seq);
            -- Additive within schema 4: older releases ignore it, so rolling back keeps working.
            CREATE TABLE IF NOT EXISTS live_turns(turn_id TEXT PRIMARY KEY REFERENCES turns(id));
            CREATE TABLE IF NOT EXISTS turn_sources(turn_id TEXT PRIMARY KEY REFERENCES turns(id), origin TEXT NOT NULL, sender TEXT);
            CREATE TABLE IF NOT EXISTS turn_cards(turn_id TEXT PRIMARY KEY REFERENCES turns(id), cards TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS turn_saved(turn_id TEXT PRIMARY KEY REFERENCES turns(id), memories TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS turn_tools(turn_id TEXT PRIMARY KEY REFERENCES turns(id), tools TEXT NOT NULL);
            PRAGMA user_version=${SCHEMA_VERSION};`);
            // Recheck under the write lock: the CLI and gateway can open a v1 database together.
            if (
                version === 1 &&
                !this.db
                    .prepare("SELECT 1 FROM pragma_table_info('devices') WHERE name='trusted_host'")
                    .get()
            )
                this.db.exec('ALTER TABLE devices ADD COLUMN trusted_host TEXT');
            if (
                version < 3 &&
                !this.db
                    .prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='files'")
                    .get()
            )
                this.db.exec('ALTER TABLE messages ADD COLUMN files TEXT');
            const insertMeta = this.db.prepare(
                'INSERT OR IGNORE INTO meta(key, value) VALUES (?,?)'
            );
            insertMeta.run('host_key', randomKey());
            insertMeta.run('mac_key', randomKey());
            // A turn needs a device. This one is revoked from birth: it has no usable credential
            // and no release, older or newer, lists it.
            const born = this.now();
            this.db
                .prepare(
                    'INSERT OR IGNORE INTO devices(id, name, token_hash, created_at, revoked_at) VALUES (?,?,?,?,?)'
                )
                .run(HOST_DEVICE_ID, 'TARS host', randomKey(), born, born);
        });
        for (const suffix of ['-wal', '-shm'])
            if (fs.existsSync(filename + suffix)) fs.chmodSync(filename + suffix, 0o600);
    }
    close(): void {
        this.db.close();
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
    private meta(key: string): string {
        return Meta.parse(this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)).value;
    }

    /** Changes whenever another connection (for example the owner CLI) commits a write. */
    dataVersion(): number {
        return DataVersion.parse(this.db.prepare('PRAGMA data_version').get()).data_version;
    }
    fingerprint(): string {
        return formatFingerprint(this.meta('host_key'));
    }
    /** Secret key for request digests used by turn idempotency. Never leaves the host. */
    macKey(): string {
        return this.meta('mac_key');
    }

    // ---- Invitations and pairing -------------------------------------------------------------

    /** Owner-local: creates a single-use invite. Any older unconsumed invite stops working. */
    createInvite(): PairingInvite {
        const code = createInviteCode();
        const normalized = normalizeInviteCode(code);
        if (!normalized) throw new Error('Invite code generation failed');
        const now = this.now();
        this.transaction(() => {
            this.db.prepare('DELETE FROM invites').run();
            this.db
                .prepare('INSERT INTO invites(code_hash, created_at, expires_at) VALUES (?,?,?)')
                .run(sha256Hex(normalized), now, now + INVITE_TTL_MS);
        });
        return { code, expiresAt: iso(now + INVITE_TTL_MS), fingerprint: this.fingerprint() };
    }
    /** Invalidates every outstanding invite, for example after repeated wrong codes. */
    revokeInvites(): void {
        this.db.prepare('DELETE FROM invites').run();
    }
    /**
     * Atomically consumes a valid invite and opens a pending pairing. Returns null when the code is
     * unknown, used or expired; throws when too many pairings already await the owner.
     */
    startPairing(code: string, name: string): { id: string; secret: string } | null {
        const normalized = normalizeInviteCode(code);
        if (!normalized) return null;
        const now = this.now();
        return this.transaction(() => {
            this.db.prepare('DELETE FROM invites WHERE expires_at<=?').run(now);
            const consumed = this.db
                .prepare('DELETE FROM invites WHERE code_hash=?')
                .run(sha256Hex(normalized));
            if (consumed.changes !== 1) return null;
            const pending = Count.parse(
                this.db
                    .prepare(
                        "SELECT COUNT(*) AS count FROM pairings WHERE state='pending' AND expires_at>?"
                    )
                    .get(now)
            ).count;
            if (pending >= MAX_PENDING_PAIRINGS)
                throw new Error('Too many pairings are waiting for approval');
            const id = randomId('pair');
            const secret = createPairingSecret();
            this.db
                .prepare(
                    "INSERT INTO pairings(id, secret_hash, name, state, created_at, expires_at) VALUES (?,?,?,'pending',?,?)"
                )
                .run(id, sha256Hex(secret), name, now, now + PAIRING_TTL_MS);
            return { id, secret };
        });
    }
    /**
     * Exchanges an approved pairing for a device token exactly once. A wrong secret is reported as
     * not found so the endpoint does not reveal which pairing ids exist.
     */
    claimPairing(id: string, secret: string, trustedHost: string | null = null): ClaimResult {
        const now = this.now();
        return this.transaction((): ClaimResult => {
            const raw = this.db.prepare('SELECT * FROM pairings WHERE id=?').get(id);
            if (!raw) return { kind: 'not_found' };
            const pairing = PairingRow.parse(raw);
            if (!digestsEqual(pairing.secret_hash, sha256Hex(secret))) return { kind: 'not_found' };
            if (pairing.state === 'claimed') return { kind: 'claimed' };
            if (pairing.state === 'declined') return { kind: 'declined' };
            if (pairing.expires_at <= now) return { kind: 'expired' };
            if (pairing.state === 'pending') return { kind: 'pending' };
            // Cookie credentials cannot be presented to an explicit bearer client or vice versa.
            const token = trustedHost ? randomKey() : createDeviceToken();
            const deviceId = randomId('dev');
            this.db
                .prepare(
                    'INSERT INTO devices(id, name, token_hash, created_at, last_seen_at, trusted_host) VALUES (?,?,?,?,?,?)'
                )
                .run(deviceId, pairing.name, sha256Hex(token), now, now, trustedHost);
            this.db
                .prepare("UPDATE pairings SET state='claimed', device_id=? WHERE id=?")
                .run(deviceId, id);
            return { kind: 'issued', token, deviceId };
        });
    }
    /** Owner-local: pairings waiting for approval, oldest first. */
    listPendingPairings(): PendingPairing[] {
        return this.db
            .prepare(
                "SELECT * FROM pairings WHERE state='pending' AND expires_at>? ORDER BY created_at"
            )
            .all(this.now())
            .map((raw) => {
                const row = PairingRow.parse(raw);
                return {
                    id: row.id,
                    name: row.name,
                    createdAt: iso(row.created_at),
                    expiresAt: iso(row.expires_at)
                };
            });
    }
    /** Owner-local decision. Throws unless the pairing is pending and unexpired. */
    decidePairing(id: string, decision: 'approve' | 'decline'): void {
        const now = this.now();
        const result =
            decision === 'approve'
                ? this.db
                      .prepare(
                          "UPDATE pairings SET state='approved', expires_at=? WHERE id=? AND state='pending' AND expires_at>?"
                      )
                      .run(now + PAIRING_TTL_MS, id, now)
                : this.db
                      .prepare(
                          "UPDATE pairings SET state='declined' WHERE id=? AND state='pending' AND expires_at>?"
                      )
                      .run(id, now);
        if (result.changes !== 1) throw new Error('No pending pairing with that id');
    }

    // ---- Devices -----------------------------------------------------------------------------

    /** Returns the active device for the specified credential and transport, or null. Refreshes last-seen coarsely. */
    authenticate(token: string, trustedHost: string | null = null): GatewayDevice | null {
        const now = this.now();
        const raw = this.db
            .prepare(
                `SELECT id, name, created_at, last_seen_at FROM devices WHERE token_hash=? AND trusted_host IS ? AND ${ACTIVE_DEVICE}`
            )
            .get(sha256Hex(token), trustedHost, now - TRUSTED_SESSION_TTL_MS);
        if (!raw) return null;
        const device = DeviceRow.parse(raw);
        if (device.last_seen_at === null || now - device.last_seen_at >= LAST_SEEN_RESOLUTION_MS) {
            this.db.prepare('UPDATE devices SET last_seen_at=? WHERE id=?').run(now, device.id);
            device.last_seen_at = now;
        }
        return toDevice(device);
    }
    /** Proves to an active bearer device that this host already knows it. Null for anyone else. */
    proveHost(lookup: string, nonce: string): string | null {
        const rows = this.db
            .prepare(
                `SELECT token_hash FROM devices WHERE trusted_host IS NULL AND ${ACTIVE_DEVICE}`
            )
            .all(this.now() - TRUSTED_SESSION_TTL_MS);
        for (const row of rows) {
            const { token_hash } = TokenHashRow.parse(row);
            if (digestsEqual(deviceLookup(token_hash), lookup)) return hostProof(token_hash, nonce);
        }
        return null;
    }
    isDeviceActive(id: string): boolean {
        return Boolean(
            this.db
                .prepare(`SELECT 1 AS one FROM devices WHERE id=? AND ${ACTIVE_DEVICE}`)
                .get(id, this.now() - TRUSTED_SESSION_TTL_MS)
        );
    }
    listDevices(): GatewayDevice[] {
        return this.db
            .prepare(
                `SELECT id, name, created_at, last_seen_at FROM devices WHERE ${ACTIVE_DEVICE} ORDER BY created_at`
            )
            .all(this.now() - TRUSTED_SESSION_TTL_MS)
            .map(toDevice);
    }
    /** Returns false when the device is unknown or already revoked. */
    revokeDevice(id: string): boolean {
        return (
            this.db
                .prepare('UPDATE devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL')
                .run(this.now(), id).changes === 1
        );
    }
    revokedDeviceIds(): string[] {
        return this.db
            .prepare('SELECT id FROM devices WHERE revoked_at IS NOT NULL')
            .all()
            .map((row) => z.object({ id: z.string() }).parse(row).id);
    }

    // ---- Turns and history -------------------------------------------------------------------

    findTurn(id: string): StoredTurn | null {
        const raw = this.db
            .prepare(
                'SELECT id, device_id, private, request_mac, state, result FROM turns WHERE id=?'
            )
            .get(id);
        if (!raw) return null;
        const row = TurnRow.parse(raw);
        return {
            id: row.id,
            deviceId: row.device_id,
            isPrivate: row.private === 1,
            requestMac: row.request_mac,
            state: row.state,
            result: row.result
        };
    }
    /**
     * Durable admission. A shared turn also enters history; a private turn stores only an
     * idempotency record, never its text.
     */
    admitTurn(input: {
        id: string;
        deviceId: string;
        isPrivate: boolean;
        requestMac: string;
        text: string;
        files?: HistoryMessage['files'];
        liveVoice?: boolean;
        /** Where it came from, when it was not typed in the app. */
        origin?: string;
        /** Only for a turn that another agent sent. */
        from?: string;
        at?: number;
    }): void {
        const now = input.at ?? this.now();
        this.transaction(() => {
            this.db
                .prepare(
                    "INSERT INTO turns(id, device_id, private, request_mac, state, created_at, updated_at) VALUES (?,?,?,?,'queued',?,?)"
                )
                .run(input.id, input.deviceId, input.isPrivate ? 1 : 0, input.requestMac, now, now);
            if (!input.isPrivate) {
                if (input.origin)
                    this.db
                        .prepare('INSERT INTO turn_sources(turn_id, origin, sender) VALUES (?,?,?)')
                        .run(input.id, input.origin, input.from?.slice(0, 80) ?? null);
                if (input.liveVoice && !input.files?.length)
                    this.db.prepare('INSERT INTO live_turns(turn_id) VALUES (?)').run(input.id);
                if (
                    this.db
                        .prepare('SELECT 1 FROM imported_pi_messages WHERE id IN (?,?)')
                        .get(`${input.id}.user`, `${input.id}.assistant`)
                )
                    throw new Error('Turn id conflicts with an imported message');
                // TARS spoke first: an alert has no message of the owner before it.
                if (!input.text && !input.files?.length) return;
                this.db
                    .prepare(
                        "INSERT INTO messages(id, turn_id, role, text, at, files) VALUES (?,?,'user',?,?,?)"
                    )
                    .run(
                        `${input.id}.user`,
                        input.id,
                        input.text,
                        now,
                        input.files?.length ? JSON.stringify(MessageFiles.parse(input.files)) : null
                    );
            }
        });
    }
    /**
     * Moves a non-terminal turn forward. Returns false when the turn already reached a terminal
     * state, so a late result can never overwrite a cancellation. A shared `done` turn records the
     * assistant reply in history within the same transaction. Settled `tools` are stored with a
     * terminal shared turn in the same transaction.
     */
    updateTurn(
        id: string,
        state: Exclude<TurnState, 'queued'>,
        result: string | null,
        tools?: readonly StoredToolActivity[]
    ): boolean {
        const now = this.now();
        return this.transaction(() => {
            const turn = this.findTurn(id);
            if (!turn || (turn.state !== 'queued' && turn.state !== 'running')) return false;
            if (state === 'running' && turn.state !== 'queued') return false;
            const stored = turn.isPrivate ? null : result;
            this.db
                .prepare('UPDATE turns SET state=?, result=?, updated_at=? WHERE id=?')
                .run(state, stored, now, id);
            if (state === 'done' && !turn.isPrivate && result !== null)
                this.db
                    .prepare(
                        "INSERT INTO messages(id, turn_id, role, text, at) VALUES (?,?,'assistant',?,?)"
                    )
                    .run(`${id}.assistant`, id, result, now);
            // Invalid cards are dropped rather than failing the state change.
            const cards = tools?.length ? StoredTools.safeParse(tools.map(storedTool)) : undefined;
            if (cards?.success && state !== 'running' && !turn.isPrivate) {
                this.db
                    .prepare('INSERT OR REPLACE INTO turn_cards(turn_id, cards) VALUES (?,?)')
                    .run(id, JSON.stringify(cards.data));
                const legacy = legacyTools(cards.data);
                if (legacy.length)
                    this.db
                        .prepare('INSERT OR REPLACE INTO turn_tools(turn_id, tools) VALUES (?,?)')
                        .run(id, JSON.stringify(legacy));
            }
            return true;
        });
    }
    /** Keeps which memories a shared turn saved. Most are found after the turn ended. */
    setSaved(id: string, saved: readonly SavedRef[]): void {
        if (this.findTurn(id)?.isPrivate !== false) return;
        this.db
            .prepare('INSERT OR REPLACE INTO turn_saved(turn_id, memories) VALUES (?,?)')
            .run(id, JSON.stringify(SavedRefs.parse(saved)));
    }
    /** Tool cards of a terminal shared turn, if any were recorded. */
    turnTools(id: string): ToolActivity[] | undefined {
        const row = this.db.prepare(`SELECT ${cardsOf('?')} AS tools`).get(id, id);
        return readTools(z.object({ tools: z.string().nullable() }).parse(row).tools);
    }
    /**
     * Ephemeral context for the turn `id`: the latest completed shared turns admitted before it,
     * up to {@link MAX_RECENT_MESSAGES} messages (16 for extended Live history), oldest first. Turns with files, private, active,
     * failed or cancelled turns and imported messages are never included.
     */
    recentMessages(id: string, liveOnly = false, extended = false): RecentMessage[] {
        return this.db
            .prepare(
                `WITH earlier AS (
                    SELECT u.turn_id, u.seq, t.device_id, t.updated_at FROM messages u JOIN turns t ON t.id=u.turn_id
                    WHERE u.role='user' AND u.files IS NULL AND t.state='done' AND t.private=0
                      AND u.seq < (SELECT seq FROM messages WHERE id=?)
                    ORDER BY u.seq DESC LIMIT ?
                 )
                 SELECT m.role, m.text,
                    CASE WHEN e.device_id=current.device_id AND current.created_at-e.updated_at BETWEEN 0 AND 120000
                      AND e.seq=(SELECT max(seq) FROM messages WHERE role='user' AND seq < (SELECT seq FROM messages WHERE id=current.id||'.user'))
                    THEN 1 ELSE 0 END AS adjacent,
                    e.turn_id IN (SELECT turn_id FROM live_turns) AS spoken,
                    CASE WHEN m.role='assistant' THEN
                    ${cardsOf('e.turn_id')} END AS cards FROM earlier e JOIN messages m
                   ON m.id IN (e.turn_id || '.user', e.turn_id || '.assistant')
                 JOIN turns current ON current.id=?
                 WHERE ?=0 OR e.turn_id IN (SELECT turn_id FROM live_turns)
                 ORDER BY e.seq, m.role='assistant'`
            )
            .all(
                `${id}.user`,
                extended ? 8 : Math.ceil(MAX_RECENT_MESSAGES / 2),
                id,
                liveOnly ? 1 : 0
            )
            .map((raw) => {
                const { role, text, cards, adjacent, spoken } = RecentRow.extend({
                    cards: z.string().nullable(),
                    adjacent: z.number(),
                    spoken: z.number()
                }).parse(raw);
                const tools = readTools(cards) ?? [];
                const verified =
                    extended &&
                    adjacent &&
                    spoken &&
                    tools.length === 1 &&
                    tools.some((t) => t.name === 'calendar' && t.state === 'done');
                const mail = tools.find((t) => t.name === 'mail');
                const current =
                    extended &&
                    adjacent &&
                    spoken &&
                    tools.length === 1 &&
                    mail?.state === 'done' &&
                    ['Found results', 'Nothing found', 'Partial results'].includes(
                        mail.summary ?? ''
                    );
                return {
                    role,
                    text: boundText(text, MAX_RECENT_MESSAGE_CHARS),
                    ...(verified && { calendarRead: true }),
                    ...(mail && { mailRead: current ? ('current' as const) : ('prior' as const) })
                };
            })
            .slice(extended ? -16 : -MAX_RECENT_MESSAGES);
    }
    /**
     * Startup recovery: work admitted by a previous process is marked failed, never re-run.
     * Returns the number of turns fenced.
     */
    failInterruptedTurns(notice: string): number {
        return Number(
            this.db
                .prepare(
                    "UPDATE turns SET state='failed', result=CASE WHEN private=1 THEN NULL ELSE ? END, updated_at=? WHERE state IN ('queued','running')"
                )
                .run(notice, this.now()).changes
        );
    }
    /** Owner-local preview. Never initializes or migrates a database. */
    static previewHistoricalPiImport(
        filename: string | undefined,
        messages: readonly HistoricalPiMessage[]
    ): HistoricalPiImportCounts {
        if (!filename) return planHistoricalPiImport(undefined, 0, messages).counts;
        const db = new DatabaseSync(filename, { readOnly: true });
        try {
            db.exec('BEGIN');
            const version = databaseVersion(db);
            if (version < 1 || version > SCHEMA_VERSION)
                throw new Error('Unrecognized gateway database version');
            return planHistoricalPiImport(db, version, messages).counts;
        } finally {
            db.close();
        }
    }

    /** Owner-local import. Place historical rows in the timeline without creating turns or devices. */
    importHistoricalPiMessages(messages: readonly HistoricalPiMessage[]): HistoricalPiImportCounts {
        return this.transaction(() => {
            const { counts, pending } = planHistoricalPiImport(this.db, SCHEMA_VERSION, messages);
            const insert = this.db.prepare(
                'INSERT INTO imported_pi_messages(id,role,text,at) VALUES (?,?,?,?)'
            );
            for (const { id, role, text, at } of pending) insert.run(id, role, text, at);
            return counts;
        });
    }

    /** Most recent shared messages, oldest first. Private turns never appear here. */
    listHistory(
        limit: number,
        { before, query }: { before?: string; query?: string } = {}
    ): HistoryMessage[] {
        const filters: string[] = [];
        const params: string[] = [];
        if (before !== undefined) {
            filters.push('(at, origin, seq) < (SELECT at, origin, seq FROM timeline WHERE id=?)');
            params.push(before);
        }
        if (query) {
            filters.push('instr(unicode_lower(text), ?) > 0');
            params.push(query.toLowerCase());
        }
        const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
        return this.db
            .prepare(
                `WITH timeline AS NOT MATERIALIZED (
                    SELECT id, role, text, at, files, 1 AS origin, seq, turn_id FROM messages
                    UNION ALL
                    SELECT id, role, text, at, NULL AS files, 0 AS origin, seq, NULL AS turn_id FROM imported_pi_messages
                 )
                 SELECT id, role, text, at, files,
                   ${cardsOf('timeline.turn_id')} AS tools,
                   (SELECT origin FROM turn_sources WHERE turn_sources.turn_id=timeline.turn_id AND (role='user' OR origin IN ('pulse','schedule'))) AS source,
                   (SELECT memories FROM turn_saved WHERE turn_saved.turn_id=timeline.turn_id) AS saved,
                   CASE WHEN role='user' THEN (SELECT sender FROM turn_sources WHERE turn_sources.turn_id=timeline.turn_id) END AS sender,
                   CASE WHEN role='user' THEN (SELECT state FROM turns WHERE turns.id=timeline.turn_id AND state IN ('failed','cancelled')) END AS outcome
                 FROM timeline ${where}
                 ORDER BY at DESC, origin DESC, seq DESC LIMIT ?`
            )
            .all(...params, limit)
            .reverse()
            .map((raw) => {
                const { id, role, text, at, files, tools, source, sender, outcome, saved } =
                    MessageRow.parse(raw);
                const last = role === 'assistant' || outcome;
                const cards = last ? readTools(tools) : undefined;
                return {
                    id,
                    role,
                    text,
                    at: iso(at),
                    ...(files && { files: MessageFiles.parse(JSON.parse(files)) }),
                    ...(cards && { tools: cards }),
                    ...(source && { origin: source }),
                    ...(sender && { from: sender }),
                    ...(outcome && { outcome }),
                    ...(last && saved && { saved: readSaved(saved) })
                };
            });
    }
}

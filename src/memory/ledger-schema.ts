import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/**
 * Memory ledger storage: the canonical SQLite schema for scoped memories, their revisions,
 * provenance, learning candidates, content-free suppressions and the legacy migration journal.
 * Invariants are enforced by SQL constraints and transactions, not only by TypeScript types.
 */

export const LEDGER_SCHEMA_VERSION = 1;

export const MEMORY_KINDS = [
    'preference',
    'fact',
    'relationship',
    'constraint',
    'decision',
    'lesson',
    'episode'
] as const;
export const MemoryKind = z.enum(MEMORY_KINDS);
export type MemoryKind = z.infer<typeof MemoryKind>;

/** `personal` is the owner-global scope; projects are `project:<slug>`. */
export const PERSONAL_SCOPE = 'personal';
export const MemoryScope = z
    .string()
    .regex(
        /^(personal|project:[a-z0-9][a-z0-9-]{0,62})$/,
        'scope must be "personal" or "project:<lowercase-slug>"'
    );
export type MemoryScope = z.infer<typeof MemoryScope>;

export const MEMORY_VALUE_MAX_CHARS = 4_000;
export const MemoryValue = z
    .string()
    .transform((value) => value.trim())
    .pipe(z.string().min(1, 'value must not be empty').max(MEMORY_VALUE_MAX_CHARS));

export const MemoryId = z.string().regex(/^mem_[0-9a-f-]{36}$/, 'invalid memory id');
export const CandidateId = z.string().regex(/^cand_[0-9a-f-]{36}$/, 'invalid candidate id');
export const Revision = z.number().int().min(1);

/** Who is asking. Only a host-verified owner may write confirmed memory directly. */
export const MEMORY_PRINCIPALS = ['owner', 'relay', 'worker', 'job', 'guild', 'external'] as const;
export type MemoryPrincipal = (typeof MEMORY_PRINCIPALS)[number];

export type MemoryCertainty = 'confirmed' | 'imported';
export type MemorySourceKind = 'owner' | 'import' | 'learned';
export type EvidenceOrigin =
    'owner' | 'import' | 'conversation' | 'document' | 'assistant' | 'tool';

export type LedgerErrorCode = 'invalid' | 'not_found' | 'conflict' | 'forbidden';

/** Request-level failure. `code` lets HTTP, MCP and CLI adapters choose a status. */
export class LedgerError extends Error {
    public readonly code: LedgerErrorCode;
    public constructor(code: LedgerErrorCode, message: string) {
        super(message);
        this.name = 'LedgerError';
        this.code = code;
    }
}

const KIND_CHECK = MEMORY_KINDS.map((kind) => `'${kind}'`).join(',');

const SCHEMA_V1 = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE scope(
    id TEXT PRIMARY KEY CHECK (id = 'personal' OR id GLOB 'project:[a-z0-9]*'),
    includes_personal INTEGER NOT NULL DEFAULT 1 CHECK (includes_personal IN (0, 1)),
    epoch INTEGER NOT NULL DEFAULT 1 CHECK (epoch >= 1),
    created_at TEXT NOT NULL
);
CREATE TABLE memory(
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL REFERENCES scope(id),
    kind TEXT NOT NULL CHECK (kind IN (${KIND_CHECK})),
    subject TEXT,
    predicate TEXT,
    exclusive INTEGER NOT NULL DEFAULT 0 CHECK (exclusive IN (0, 1)),
    pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    status TEXT NOT NULL CHECK (status IN ('active', 'forgotten')),
    value_digest TEXT,
    current_revision INTEGER NOT NULL CHECK (current_revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (exclusive = 0 OR status = 'forgotten' OR (subject IS NOT NULL AND predicate IS NOT NULL)),
    CHECK (status = 'forgotten' OR value_digest IS NOT NULL),
    FOREIGN KEY (id, current_revision) REFERENCES memory_revision(memory_id, revision)
        DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX memory_exclusive_active ON memory(scope_id, subject, predicate)
    WHERE status = 'active' AND exclusive = 1;
CREATE INDEX memory_scope_value ON memory(scope_id, value_digest) WHERE status = 'active';
CREATE INDEX memory_status_updated ON memory(status, updated_at);
CREATE TABLE memory_revision(
    memory_id TEXT NOT NULL REFERENCES memory(id) DEFERRABLE INITIALLY DEFERRED,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    value TEXT,
    certainty TEXT NOT NULL CHECK (certainty IN ('confirmed', 'imported')),
    source_kind TEXT NOT NULL CHECK (source_kind IN ('owner', 'import', 'learned')),
    source_label TEXT NOT NULL,
    created_by TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    valid_from TEXT,
    valid_to TEXT,
    expires_at TEXT,
    supersedes INTEGER CHECK (supersedes IS NULL OR supersedes = revision - 1),
    PRIMARY KEY (memory_id, revision)
);
CREATE TABLE evidence(
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL REFERENCES scope(id),
    origin_class TEXT NOT NULL
        CHECK (origin_class IN ('owner', 'import', 'conversation', 'document', 'assistant', 'tool')),
    locator TEXT,
    locator_digest TEXT NOT NULL,
    excerpt TEXT,
    excerpt_start INTEGER,
    excerpt_end INTEGER,
    content_digest TEXT,
    observed_at TEXT,
    source_zone TEXT,
    recorded_at TEXT NOT NULL
);
CREATE TABLE memory_evidence(
    memory_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    evidence_id TEXT NOT NULL REFERENCES evidence(id) ON DELETE CASCADE,
    PRIMARY KEY (memory_id, revision, evidence_id),
    FOREIGN KEY (memory_id, revision) REFERENCES memory_revision(memory_id, revision)
);
CREATE INDEX memory_evidence_evidence ON memory_evidence(evidence_id);
CREATE TABLE memory_candidate(
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL REFERENCES scope(id),
    memory_id TEXT REFERENCES memory(id),
    base_revision INTEGER,
    kind TEXT NOT NULL CHECK (kind IN (${KIND_CHECK})),
    subject TEXT,
    predicate TEXT,
    exclusive INTEGER NOT NULL DEFAULT 0 CHECK (exclusive IN (0, 1)),
    value TEXT,
    value_digest TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'stale', 'withdrawn')),
    reason TEXT NOT NULL,
    proposed_by TEXT NOT NULL,
    extractor TEXT NOT NULL,
    dedupe_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    decided_at TEXT,
    CHECK ((memory_id IS NULL) = (base_revision IS NULL)),
    CHECK (status IN ('declined', 'withdrawn') OR value IS NOT NULL)
);
CREATE INDEX memory_candidate_status ON memory_candidate(status, created_at);
CREATE INDEX memory_candidate_memory ON memory_candidate(memory_id);
CREATE TABLE candidate_evidence(
    candidate_id TEXT NOT NULL REFERENCES memory_candidate(id),
    evidence_id TEXT NOT NULL REFERENCES evidence(id) ON DELETE CASCADE,
    PRIMARY KEY (candidate_id, evidence_id)
);
CREATE TABLE suppression(
    scope_id TEXT NOT NULL REFERENCES scope(id),
    target TEXT NOT NULL CHECK (target IN ('value', 'locator')),
    digest TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('forgotten', 'declined')),
    policy_epoch INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (scope_id, target, digest)
);
CREATE TABLE migration_batch(
    id TEXT PRIMARY KEY,
    importer_version INTEGER NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    report TEXT NOT NULL
);
CREATE TABLE migration_item(
    importer_version INTEGER NOT NULL,
    source_kind TEXT NOT NULL,
    locator_digest TEXT NOT NULL,
    content_digest TEXT NOT NULL,
    batch_id TEXT NOT NULL REFERENCES migration_batch(id),
    disposition TEXT NOT NULL
        CHECK (disposition IN ('imported', 'merged', 'quarantined', 'excluded', 'invalid')),
    destination TEXT,
    reason TEXT NOT NULL,
    PRIMARY KEY (importer_version, source_kind, locator_digest, content_digest)
);
CREATE INDEX migration_item_locator ON migration_item(source_kind, locator_digest);
CREATE VIRTUAL TABLE memory_fts USING fts5(
    memory_id UNINDEXED,
    scope_id UNINDEXED,
    revision UNINDEXED,
    subject,
    predicate,
    value,
    tokenize = 'unicode61 remove_diacritics 2'
);
INSERT INTO memory_fts(memory_fts, rank) VALUES ('secure-delete', 1);
`;

const UserVersionRow = z.object({ user_version: z.number() });

function secureFile(filename: string): void {
    for (const suffix of ['', '-wal', '-shm'])
        if (fs.existsSync(filename + suffix)) fs.chmodSync(filename + suffix, 0o600);
}

/**
 * Opens (and if needed creates) a ledger database with WAL, foreign keys, secure deletion and a
 * busy timeout. `:memory:` is accepted for previews that must not create files.
 */
export function openLedgerDatabase(filename: string): DatabaseSync {
    const inMemory = filename === ':memory:';
    if (!inMemory) {
        const directory = path.dirname(filename);
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const stat = fs.lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink())
            throw new Error('Memory ledger directory is unsafe');
        if (fs.existsSync(filename) && fs.lstatSync(filename).isSymbolicLink())
            throw new Error('Memory ledger database cannot be a symlink');
    }
    const db = new DatabaseSync(filename);
    try {
        if (!inMemory) fs.chmodSync(filename, 0o600);
        db.exec(
            'PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;'
        );
        if (!inMemory) db.exec('PRAGMA journal_mode=WAL;');
        const version = UserVersionRow.parse(db.prepare('PRAGMA user_version').get()).user_version;
        if (version > LEDGER_SCHEMA_VERSION)
            throw new Error('Memory ledger database requires a newer Tars');
        if (version < 1) {
            db.exec('BEGIN IMMEDIATE');
            try {
                db.exec(SCHEMA_V1);
                db.exec(`PRAGMA user_version=${LEDGER_SCHEMA_VERSION}`);
                db.exec('COMMIT');
            } catch (error) {
                db.exec('ROLLBACK');
                throw error;
            }
        }
        if (!inMemory) secureFile(filename);
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

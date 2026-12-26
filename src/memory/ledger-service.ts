import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { type DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { sharedFacts } from './grounding.js';
import {
    CandidateId,
    type EvidenceOrigin,
    LedgerError,
    MemoryId,
    MemoryKind,
    type MemoryPrincipal,
    MemoryScope,
    MemoryValue,
    PERSONAL_SCOPE,
    Revision,
    openLedgerDatabase,
    type MemoryCertainty,
    type MemorySourceKind
} from './ledger-schema.js';

// ── Public types ──────────────────────────────────────

/** Owner-facing memory row; the `/v2/memory` list item contract. */
export interface MemorySummary {
    readonly id: string;
    readonly kind: MemoryKind;
    readonly value: string;
    readonly scope: string;
    readonly source: string;
    readonly revision: number;
}

/** One revision; the `/v2/memory/:id` version contract. Newest first. */
export interface MemoryVersion {
    readonly value: string;
    readonly revision: number;
    readonly source: string;
}

/** The caller of a write. Only an owner outside a private session may write memory directly. */
export interface MemoryActor {
    readonly principal: MemoryPrincipal;
    readonly private?: boolean;
    /** Audit label such as a device id or `cli`; never authorization. */
    readonly label?: string;
}

/**
 * The caller of a read. Owners see personal memory plus the explicitly selected project (unless
 * that project opts out of personal context). Every other principal sees only `grantedScopes`.
 */
export interface MemoryReader {
    readonly principal: MemoryPrincipal;
    readonly project?: string;
    readonly private?: boolean;
    readonly grantedScopes?: readonly string[];
}

const IsoInstant = z
    .string()
    .datetime({ offset: true })
    .transform((value) => new Date(value).toISOString());

export const EvidenceInput = z
    .object({
        origin: z.enum(['owner', 'import', 'conversation', 'document', 'assistant', 'tool']),
        locator: z.string().min(1).max(1_000),
        excerpt: z.string().max(2_000).optional(),
        excerptStart: z.number().int().min(0).optional(),
        excerptEnd: z.number().int().min(0).optional(),
        observedAt: z.string().max(64).optional(),
        /** IANA zone; omit when the source time zone is unknown. */
        sourceZone: z.string().max(64).optional()
    })
    .strict();
export type EvidenceInput = z.input<typeof EvidenceInput>;

const Validity = {
    validFrom: IsoInstant.optional(),
    validTo: IsoInstant.optional(),
    expiresAt: IsoInstant.optional()
};

export const RememberInput = z
    .object({
        kind: MemoryKind,
        value: MemoryValue,
        scope: MemoryScope.default(PERSONAL_SCOPE),
        subject: z.string().trim().min(1).max(200).optional(),
        predicate: z.string().trim().min(1).max(200).optional(),
        /** One active value per scope/subject/predicate; a new value supersedes the old one. */
        exclusive: z.boolean().default(false),
        pinned: z.boolean().default(false),
        evidence: z.array(EvidenceInput).max(20).default([]),
        ...Validity
    })
    .strict()
    .refine((input) => !input.exclusive || (input.subject && input.predicate), {
        message: 'exclusive memories need subject and predicate'
    });
export type RememberInput = z.input<typeof RememberInput>;

export const CorrectInput = z
    .object({
        value: MemoryValue,
        expectedRevision: Revision,
        pinned: z.boolean().optional(),
        evidence: z.array(EvidenceInput).max(20).default([]),
        ...Validity
    })
    .strict();
export type CorrectInput = z.input<typeof CorrectInput>;

export const ProposeInput = z
    .object({
        scope: MemoryScope.default(PERSONAL_SCOPE),
        kind: MemoryKind,
        value: MemoryValue,
        subject: z.string().trim().min(1).max(200).optional(),
        predicate: z.string().trim().min(1).max(200).optional(),
        exclusive: z.boolean().default(false),
        memoryId: MemoryId.optional(),
        baseRevision: Revision.optional(),
        reason: z.string().trim().min(1).max(500),
        extractor: z.string().trim().min(1).max(100),
        evidence: z.array(EvidenceInput).min(1).max(20)
    })
    .strict()
    .refine((input) => (input.memoryId === undefined) === (input.baseRevision === undefined), {
        message: 'memoryId and baseRevision go together'
    })
    .refine((input) => !input.exclusive || (input.subject && input.predicate), {
        message: 'exclusive candidates need subject and predicate'
    });
export type ProposeInput = z.input<typeof ProposeInput>;

export interface RememberResult {
    readonly memory: MemorySummary;
    /** False when an identical active memory already existed (idempotent repeat). */
    readonly created: boolean;
    /** Set when an exclusive value replaced an older one; offer Undo by correcting back. */
    readonly superseded?: { readonly id: string; readonly revision: number };
}

export interface ForgetResult {
    readonly id: string;
    readonly scope: string;
    readonly generation: number;
}

export type CandidateStatus = 'pending' | 'accepted' | 'declined' | 'stale' | 'withdrawn';

export interface MemoryCandidateView {
    readonly id: string;
    readonly scope: string;
    readonly kind: MemoryKind;
    readonly value: string | null;
    readonly memoryId: string | null;
    readonly baseRevision: number | null;
    /** Current value of the target memory, for side-by-side review. */
    readonly currentValue: string | null;
    readonly reason: string;
    readonly status: CandidateStatus;
    readonly proposedBy: string;
    readonly extractor: string;
    readonly createdAt: string;
}

export interface ProposeResult {
    /**
     * pending: new reviewable candidate. duplicate: replay of an existing candidate.
     * suppressed: forgotten or declined content; nothing stored. redundant: already remembered.
     * stale: based on an older revision than the current one; nothing stored.
     */
    readonly status: 'pending' | 'duplicate' | 'suppressed' | 'redundant' | 'stale';
    readonly candidate?: MemoryCandidateView;
}

export type RecallBudget = 'routine' | 'voice' | 'deep';

export interface RecallOptions {
    readonly budget?: RecallBudget;
    readonly asOf?: Date;
    /**
     * Recall that nobody asked for, before each message. An imported note then has to match more of
     * the message, so "I paid it" does not bring back every old note with the word "paid".
     */
    readonly unprompted?: boolean;
    /** Optional host-side narrowing, never a substitute for reader scope or validity. */
    readonly filter?: {
        readonly kinds: readonly MemoryKind[];
        readonly matches: (value: string) => boolean;
    };
}

export interface RecallItem {
    readonly memoryId: string;
    readonly kind: MemoryKind;
    readonly scope: string;
    readonly value: string;
    readonly revision: number;
    readonly source: string;
    readonly certainty: MemoryCertainty;
    readonly recordedAt: string;
    readonly pinned: boolean;
    readonly score: number;
}

export interface RecallPacket {
    /** Ledger generation at read time; part of any cache key. */
    readonly generation: number;
    readonly scopes: readonly string[];
    readonly items: readonly RecallItem[];
    /** More matching evidence existed than the budget allowed. */
    readonly truncated: boolean;
    readonly reason: 'ok' | 'private' | 'no-scope' | 'no-query' | 'no-match';
}

export interface MemoryProjection {
    /** Changes only when the projected content or a scope epoch changes. */
    readonly key: string;
    readonly scopes: readonly string[];
    readonly items: readonly MemorySummary[];
    readonly markdown: string;
}

export interface EvidenceView {
    readonly id: string;
    readonly origin: EvidenceOrigin;
    readonly locator: string | null;
    readonly excerpt: string | null;
    readonly observedAt: string | null;
    /** Null means the source time zone is unknown. */
    readonly sourceZone: string | null;
    /** For file-backed imports: whether the source still exists. Null when not checkable. */
    readonly available: boolean | null;
}

export interface RevisionExplanation {
    readonly revision: number;
    readonly value: string;
    readonly source: string;
    readonly certainty: MemoryCertainty;
    readonly createdBy: string;
    readonly recordedAt: string;
    readonly validFrom: string | null;
    readonly validTo: string | null;
    readonly expiresAt: string | null;
    readonly supersedes: number | null;
    readonly evidence: readonly EvidenceView[];
}

/** Answer to "why do you remember this?". */
export interface MemoryExplanation {
    readonly memory: MemorySummary & {
        readonly pinned: boolean;
        readonly subject: string | null;
        readonly predicate: string | null;
    };
    readonly revisions: readonly RevisionExplanation[];
}

export interface MemoryChange {
    readonly type: 'remembered' | 'corrected' | 'forgotten' | 'candidate' | 'imported' | 'scope';
    readonly memoryId?: string;
    readonly candidateId?: string;
    /** Who made the change, for example `owner:conversation`. */
    readonly by?: string;
    readonly scopes: readonly string[];
    readonly generation: number;
}

/** One saved revision, for the note that offers to undo it. */
export interface SavedNote {
    readonly id: string;
    readonly revision: number;
    /** Empty once it is forgotten: nothing keeps the words. */
    readonly text: string;
    /** `changed`: a later edit replaced it, so there is nothing left to undo here. */
    readonly state: 'saved' | 'undone' | 'changed';
    /** The memory that this one replaced. Undo brings it back. */
    readonly was?: string;
}

export interface MemoryLedgerOptions {
    readonly now?: () => Date;
    /** Home used to check whether file-backed import evidence still exists. */
    readonly home?: string;
}

const RECALL_BUDGETS: Record<RecallBudget, { items: number; chars: number }> = {
    routine: { items: 6, chars: 4_800 },
    voice: { items: 3, chars: 1_600 },
    deep: { items: 20, chars: 16_000 }
};
const RECALL_POOL = 64;
const PROJECTION_ITEMS = 80;
const PROJECTION_CHARS = 6_000;
/** The owner's curated profile files from before the ledger. They were always part of the prompt. */
const PROFILE_SOURCES = ['import:USER.md', 'import:MEMORY.md'];

// ── Row schemas ───────────────────────────────────────

const MetaRow = z.object({ value: z.string() });
const SummaryRow = z.object({
    id: z.string(),
    kind: MemoryKind,
    scope_id: z.string(),
    current_revision: z.number(),
    value: z.string(),
    source_label: z.string()
});
const MemoryStateRow = z.object({
    id: z.string(),
    scope_id: z.string(),
    kind: MemoryKind,
    subject: z.string().nullable(),
    predicate: z.string().nullable(),
    exclusive: z.number(),
    pinned: z.number(),
    status: z.enum(['active', 'forgotten']),
    value_digest: z.string().nullable(),
    current_revision: z.number()
});
type MemoryStateRow = z.infer<typeof MemoryStateRow>;
const RevisionRow = z.object({
    revision: z.number(),
    value: z.string().nullable(),
    certainty: z.enum(['confirmed', 'imported']),
    source_label: z.string(),
    created_by: z.string(),
    recorded_at: z.string(),
    valid_from: z.string().nullable(),
    valid_to: z.string().nullable(),
    expires_at: z.string().nullable(),
    supersedes: z.number().nullable()
});
const EvidenceRow = z.object({
    id: z.string(),
    origin_class: z.enum(['owner', 'import', 'conversation', 'document', 'assistant', 'tool']),
    locator: z.string().nullable(),
    excerpt: z.string().nullable(),
    observed_at: z.string().nullable(),
    source_zone: z.string().nullable()
});
const CandidateRow = z.object({
    id: z.string(),
    scope_id: z.string(),
    memory_id: z.string().nullable(),
    base_revision: z.number().nullable(),
    kind: MemoryKind,
    subject: z.string().nullable(),
    predicate: z.string().nullable(),
    exclusive: z.number(),
    value: z.string().nullable(),
    value_digest: z.string().nullable(),
    status: z.enum(['pending', 'accepted', 'declined', 'stale', 'withdrawn']),
    reason: z.string(),
    proposed_by: z.string(),
    extractor: z.string(),
    created_at: z.string(),
    current_value: z.string().nullable()
});
type CandidateRow = z.infer<typeof CandidateRow>;
const RecallRow = z.object({
    id: z.string(),
    kind: MemoryKind,
    scope_id: z.string(),
    pinned: z.number(),
    value_digest: z.string(),
    current_revision: z.number(),
    value: z.string(),
    certainty: z.enum(['confirmed', 'imported']),
    source_label: z.string(),
    recorded_at: z.string(),
    score: z.number()
});
const ScopeRow = z.object({ id: z.string(), includes_personal: z.number(), epoch: z.number() });
const IdRevisionRow = z.object({ id: z.string(), current_revision: z.number() });
const DigestRow = z.object({ value: z.string().nullable() });
const LocatorDigestRow = z.object({ id: z.string(), locator_digest: z.string() });
const CountRow = z.object({ count: z.number() });
const DestinationRow = z.object({ destination: z.string().nullable() });

// prettier-ignore
const SEARCH_STOPWORDS = new Set([
    'a', 'about', 'an', 'and', 'are', 'as', 'at', 'be', 'did', 'do', 'does', 'for', 'from',
    'how', 'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'say', 'that', 'the', 'this',
    'to', 'was', 'we', 'what', 'when', 'where', 'which', 'who', 'why', 'you', 'your'
]);

/**
 * Builds a relaxed FTS5 query: every distinct term is an optional prefix match, so a single
 * matching field is enough. No transcript-wide mandatory AND. Returns null for an empty query.
 */
export function buildRecallQuery(query: string): string | null {
    const tokens = [
        ...new Set(
            query
                .normalize('NFKC')
                .toLowerCase()
                .match(/[\p{L}\p{N}]+/gu) ?? []
        )
    ].filter((token) => token.length > 1 || /\p{N}/u.test(token));
    const useful = tokens.filter((token) => !SEARCH_STOPWORDS.has(token));
    const chosen = (useful.length > 0 ? useful : tokens).slice(0, 16);
    if (chosen.length === 0) return null;
    return chosen.map((token) => `"${token}"*`).join(' OR ');
}

function normalizeForDigest(text: string): string {
    return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function nullable<T>(value: T | undefined): T | null {
    return value === undefined ? null : value;
}

// ── Import seam ───────────────────────────────────────

export interface ImportEvidence {
    readonly locator: string;
    readonly locatorDigest: string;
    readonly contentDigest: string;
    readonly excerptStart?: number;
    readonly excerptEnd?: number;
    readonly observedAt?: string;
    readonly sourceZone?: string;
}

export interface ImportMemoryInput {
    readonly scope: string;
    readonly kind: MemoryKind;
    readonly value: string;
    readonly subject?: string;
    readonly predicate?: string;
    readonly exclusive: boolean;
    readonly sourceLabel: string;
}

/**
 * Write seam used by ledger-migration inside one ledger transaction. It never writes confirmed
 * owner memory: imports are `imported` certainty and conflicts become candidates.
 */
export interface LedgerImportContext {
    digest(purpose: 'locator' | 'content' | 'value', text: string): string;
    hasMigrationItem(
        version: number,
        source: string,
        locatorDigest: string,
        contentDigest: string
    ): boolean;
    /** Active memory a previous version of this source unit was imported or merged into. */
    priorImportDestination(version: number, source: string, locatorDigest: string): string | null;
    isSuppressed(scope: string, target: 'value' | 'locator', digest: string): boolean;
    activeByValue(scope: string, valueDigest: string): { id: string; revision: number } | null;
    activeExclusive(
        scope: string,
        subject: string,
        predicate: string
    ): { id: string; revision: number; valueDigest: string } | null;
    memoryState(id: string): { revision: number; valueDigest: string | null; active: boolean };
    createMemory(input: ImportMemoryInput, evidence: ImportEvidence): string;
    linkEvidence(memoryId: string, evidence: ImportEvidence): void;
    createCandidate(
        input: ImportMemoryInput & { memoryId?: string; baseRevision?: number; reason: string },
        evidence: ImportEvidence
    ): string;
    recordItem(item: {
        version: number;
        source: string;
        locatorDigest: string;
        contentDigest: string;
        disposition: 'imported' | 'merged' | 'quarantined' | 'excluded' | 'invalid';
        destination: string | null;
        reason: string;
    }): void;
}

// ── Service ───────────────────────────────────────────

/**
 * MemoryLedger — the single writer for canonical scoped memory. SQLite holds revisions, scope,
 * provenance and eligibility; derived indexes (FTS) are updated in the same transaction so recall
 * never serves a stale revision. Methods are synchronous; one instance per database file.
 */
export class MemoryLedger {
    public readonly filename: string;
    private readonly db: DatabaseSync;
    private readonly now: () => Date;
    private readonly home: string | null;
    private readonly salt: string;
    private readonly listeners = new Set<(change: MemoryChange) => void>();
    private inTransaction = false;

    public constructor(filename: string, options: MemoryLedgerOptions = {}) {
        this.filename = filename;
        this.now = options.now ?? (() => new Date());
        this.home = options.home ?? null;
        this.db = openLedgerDatabase(filename);
        this.db
            .prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?), (?, ?)')
            .run('digest_salt', randomBytes(32).toString('hex'), 'generation', '0');
        this.salt = MetaRow.parse(
            this.db.prepare("SELECT value FROM meta WHERE key = 'digest_salt'").get()
        ).value;
    }

    public close(): void {
        this.listeners.clear();
        this.db.close();
    }

    /** Called after every committed change; use it to invalidate projections, sessions and devices. */
    public onChange(listener: (change: MemoryChange) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    public generation(): number {
        return Number(
            MetaRow.parse(this.db.prepare("SELECT value FROM meta WHERE key = 'generation'").get())
                .value
        );
    }

    // ── Owner reads ──

    /** Active memories, newest first. Owner management view; not a recall path. */
    public list(filter: { scope?: string } = {}): MemorySummary[] {
        const scope = filter.scope === undefined ? null : MemoryScope.parse(filter.scope);
        const rows = this.db
            .prepare(
                `${SUMMARY_SELECT} WHERE m.status = 'active' AND (? IS NULL OR m.scope_id = ?)
                 ORDER BY m.updated_at DESC, m.id`
            )
            .all(scope, scope);
        return rows.map((row) => toSummary(SummaryRow.parse(row)));
    }

    public get(id: string): MemorySummary {
        const row = this.db
            .prepare(`${SUMMARY_SELECT} WHERE m.id = ? AND m.status = 'active'`)
            .get(this.parseId(id));
        if (!row) throw new LedgerError('not_found', 'Memory not found');
        return toSummary(SummaryRow.parse(row));
    }

    public versions(id: string): MemoryVersion[] {
        return this.explain(id).revisions.map((revision) => ({
            value: revision.value,
            revision: revision.revision,
            source: revision.source
        }));
    }

    public explain(id: string): MemoryExplanation {
        const state = this.requireActive(this.parseId(id));
        const summary = this.get(state.id);
        const revisions = this.db
            .prepare(
                `SELECT revision, value, certainty, source_label, created_by, recorded_at, valid_from,
                        valid_to, expires_at, supersedes
                 FROM memory_revision WHERE memory_id = ? ORDER BY revision DESC`
            )
            .all(state.id)
            .map((row) => RevisionRow.parse(row));
        const evidenceQuery = this.db.prepare(
            `SELECT e.id, e.origin_class, e.locator, e.excerpt, e.observed_at, e.source_zone
             FROM memory_evidence me JOIN evidence e ON e.id = me.evidence_id
             WHERE me.memory_id = ? AND me.revision = ? ORDER BY e.recorded_at, e.id`
        );
        return {
            memory: {
                ...summary,
                pinned: state.pinned === 1,
                subject: state.subject,
                predicate: state.predicate
            },
            revisions: revisions.map((revision) => ({
                revision: revision.revision,
                value: revision.value ?? '',
                source: revision.source_label,
                certainty: revision.certainty,
                createdBy: revision.created_by,
                recordedAt: revision.recorded_at,
                validFrom: revision.valid_from,
                validTo: revision.valid_to,
                expiresAt: revision.expires_at,
                supersedes: revision.supersedes,
                evidence: evidenceQuery
                    .all(state.id, revision.revision)
                    .map((row) => this.toEvidenceView(EvidenceRow.parse(row)))
            }))
        };
    }

    // ── Owner writes ──

    /** Explicit "remember this". Idempotent for an identical active value in the same scope. */
    public remember(actor: MemoryActor, rawInput: RememberInput): RememberResult {
        this.assertOwnerWriter(actor);
        const input = RememberInput.parse(rawInput);
        const createdBy = actorLabel(actor);
        const result = this.transaction(() => {
            this.ensureScope(input.scope);
            const valueDigest = this.digest('value', input.value);
            const validity = {
                validFrom: input.validFrom,
                validTo: input.validTo,
                expiresAt: input.expiresAt
            };
            if (input.exclusive && input.subject && input.predicate) {
                const existing = this.findActiveExclusive(
                    input.scope,
                    input.subject,
                    input.predicate
                );
                if (existing) {
                    if (existing.value_digest === valueDigest)
                        return { id: existing.id, created: false };
                    this.appendRevision(existing, input.value, {
                        certainty: 'confirmed',
                        sourceKind: 'owner',
                        sourceLabel: 'owner',
                        createdBy,
                        pinned: input.pinned || existing.pinned === 1,
                        ...validity
                    });
                    this.linkOwnerEvidence(
                        existing.id,
                        existing.current_revision + 1,
                        input.scope,
                        input.evidence
                    );
                    return {
                        id: existing.id,
                        created: false,
                        superseded: { id: existing.id, revision: existing.current_revision }
                    };
                }
            } else {
                const duplicate = this.findActiveByValue(input.scope, valueDigest);
                if (duplicate) return { id: duplicate.id, created: false };
            }
            const id = this.insertMemory({
                scope: input.scope,
                kind: input.kind,
                subject: input.subject,
                predicate: input.predicate,
                exclusive: input.exclusive,
                pinned: input.pinned,
                value: input.value,
                certainty: 'confirmed',
                sourceKind: 'owner',
                sourceLabel: 'owner',
                createdBy,
                ...validity
            });
            this.linkOwnerEvidence(id, 1, input.scope, input.evidence);
            return { id, created: true };
        });
        const memory = this.get(result.id);
        if (result.created || result.superseded)
            this.emit({
                type: result.created ? 'remembered' : 'corrected',
                memoryId: result.id,
                by: createdBy,
                scopes: [memory.scope]
            });
        return { memory, created: result.created, superseded: result.superseded };
    }

    /** Owner correction ("that changed"). Requires the revision the owner saw. */
    public correct(actor: MemoryActor, id: string, rawInput: CorrectInput): MemorySummary {
        this.assertOwnerWriter(actor);
        const memoryId = this.parseId(id);
        const input = CorrectInput.parse(rawInput);
        const changed = this.transaction(() => {
            const state = this.requireActive(memoryId);
            this.assertRevision(state, input.expectedRevision);
            const current = this.currentRevision(state);
            const sameValue = state.value_digest === this.digest('value', input.value);
            const sameValidity =
                current.valid_from === nullable(input.validFrom) &&
                current.valid_to === nullable(input.validTo) &&
                current.expires_at === nullable(input.expiresAt);
            const samePin = input.pinned === undefined || input.pinned === (state.pinned === 1);
            if (sameValue && sameValidity && samePin && input.evidence.length === 0) return false;
            this.appendRevision(state, input.value, {
                certainty: 'confirmed',
                sourceKind: 'owner',
                sourceLabel: 'owner',
                createdBy: actorLabel(actor),
                pinned: input.pinned ?? state.pinned === 1,
                validFrom: input.validFrom,
                validTo: input.validTo,
                expiresAt: input.expiresAt
            });
            this.linkOwnerEvidence(
                state.id,
                state.current_revision + 1,
                state.scope_id,
                input.evidence
            );
            return true;
        });
        const memory = this.get(memoryId);
        if (changed)
            this.emit({
                type: 'corrected',
                memoryId,
                by: actorLabel(actor),
                scopes: [memory.scope]
            });
        return memory;
    }

    /**
     * Takes back one save: a new memory is forgotten and a correction returns to the earlier
     * wording. Refused when the memory changed again since, so it never drops a later edit.
     */
    public undo(actor: MemoryActor, id: string, revision: number): void {
        const { revisions, memory } = this.explain(id);
        if (memory.revision !== revision)
            throw new LedgerError('conflict', 'This memory changed since. Open Memory to edit it.');
        const previous = revisions.find((item) => item.revision === revision - 1);
        if (previous?.value)
            this.correct(actor, id, { value: previous.value, expectedRevision: revision });
        else this.forget(actor, id, revision);
    }

    /** What became of a revision that was saved earlier. */
    public savedNote(id: string, revision: number): SavedNote {
        const memory = this.loadState(this.parseId(id));
        if (!memory || memory.status !== 'active')
            return { id, revision, text: '', state: 'undone' };
        const value = (at: number) =>
            this.db
                .prepare('SELECT value FROM memory_revision WHERE memory_id = ? AND revision = ?')
                .get(id, at)?.value;
        const state =
            memory.current_revision === revision
                ? 'saved'
                : value(memory.current_revision) === value(revision - 1)
                  ? 'undone'
                  : 'changed';
        const was = state === 'saved' && value(revision - 1);
        return {
            id,
            revision,
            text: String(value(revision) ?? ''),
            state,
            ...(was && { was: String(was) })
        };
    }

    /**
     * Owner "don't remember that". Clears every plaintext revision, derived index row, exclusive
     * evidence and related candidate; keeps a content-free tombstone and keyed-digest
     * suppressions so imports and learning cannot resurrect it; bumps the scope epoch.
     */
    public forget(actor: MemoryActor, id: string, expectedRevision: number): ForgetResult {
        this.assertOwnerWriter(actor);
        const memoryId = this.parseId(id);
        const revision = Revision.parse(expectedRevision);
        const scope = this.transaction(() => {
            const state = this.requireActive(memoryId);
            this.assertRevision(state, revision);
            const createdAt = this.iso();
            const epoch = this.bumpScopeEpoch(state.scope_id);
            const suppress = this.db.prepare(
                `INSERT OR IGNORE INTO suppression(scope_id, target, digest, reason, policy_epoch, created_at)
                 VALUES (?, ?, ?, 'forgotten', ?, ?)`
            );
            const valueDigests = new Set<string>();
            for (const row of this.db
                .prepare('SELECT value FROM memory_revision WHERE memory_id = ?')
                .all(memoryId)) {
                const value = DigestRow.parse(row).value;
                if (value !== null) valueDigests.add(this.digest('value', value));
            }
            for (const digest of valueDigests)
                suppress.run(state.scope_id, 'value', digest, epoch, createdAt);

            const linkedEvidence = this.db
                .prepare(
                    `SELECT DISTINCT e.id, e.locator_digest FROM memory_evidence me
                     JOIN evidence e ON e.id = me.evidence_id WHERE me.memory_id = ?`
                )
                .all(memoryId)
                .map((row) => LocatorDigestRow.parse(row));
            for (const evidence of linkedEvidence)
                suppress.run(state.scope_id, 'locator', evidence.locator_digest, epoch, createdAt);

            this.withdrawCandidates(state.scope_id, memoryId, [...valueDigests]);
            this.db.prepare('DELETE FROM memory_evidence WHERE memory_id = ?').run(memoryId);
            this.deleteOrphanEvidence(linkedEvidence.map((evidence) => evidence.id));
            this.db
                .prepare('UPDATE memory_revision SET value = NULL WHERE memory_id = ?')
                .run(memoryId);
            this.db
                .prepare(
                    `UPDATE memory SET status = 'forgotten', subject = NULL, predicate = NULL,
                     value_digest = NULL, pinned = 0, updated_at = ? WHERE id = ?`
                )
                .run(createdAt, memoryId);
            this.db.prepare('DELETE FROM memory_fts WHERE memory_id = ?').run(memoryId);
            return state.scope_id;
        });
        // Push freed pages out of the WAL so cleared plaintext does not linger there.
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        const generation = this.emit({ type: 'forgotten', memoryId, scopes: [scope] });
        return { id: memoryId, scope, generation };
    }

    /** Owner control: whether a project's readers also receive personal memory. */
    public setProjectIncludesPersonal(
        actor: MemoryActor,
        project: string,
        includes: boolean
    ): void {
        this.assertOwnerWriter(actor);
        const scope = MemoryScope.parse(project);
        if (scope === PERSONAL_SCOPE) throw new LedgerError('invalid', 'scope must be a project');
        this.transaction(() => {
            this.ensureScope(scope);
            this.db
                .prepare('UPDATE scope SET includes_personal = ? WHERE id = ?')
                .run(includes ? 1 : 0, scope);
            this.bumpScopeEpoch(scope);
        });
        this.emit({ type: 'scope', scopes: [scope] });
    }

    // ── Learning proposals ──

    /**
     * Submit a reviewable change. Any non-private principal may propose; nothing becomes memory
     * until an owner accepts it. Replays return the same candidate; forgotten or declined content
     * is refused without storing plaintext.
     */
    public propose(actor: MemoryActor, rawInput: ProposeInput): ProposeResult {
        if (actor.private) throw new LedgerError('forbidden', 'Private sessions do not learn');
        const input = ProposeInput.parse(rawInput);
        const result = this.transaction((): ProposeResult & { created?: boolean } => {
            this.ensureScope(input.scope);
            const valueDigest = this.digest('value', input.value);
            const evidence = input.evidence.map((item) => EvidenceInput.parse(item));
            const suppressed =
                this.isSuppressed(input.scope, 'value', valueDigest) ||
                evidence.some((item) =>
                    this.isSuppressed(input.scope, 'locator', this.digest('locator', item.locator))
                );
            if (suppressed) return { status: 'suppressed' };

            let memoryId = input.memoryId ?? null;
            let baseRevision = input.baseRevision ?? null;
            if (memoryId === null && input.exclusive && input.subject && input.predicate) {
                const existing = this.findActiveExclusive(
                    input.scope,
                    input.subject,
                    input.predicate
                );
                if (existing) {
                    memoryId = existing.id;
                    baseRevision = existing.current_revision;
                }
            }
            if (memoryId !== null && baseRevision !== null) {
                const state = this.requireActive(memoryId);
                if (state.scope_id !== input.scope)
                    throw new LedgerError('invalid', 'Candidate scope differs from its memory');
                if (state.current_revision !== baseRevision) return { status: 'stale' };
                if (state.value_digest === valueDigest) return { status: 'redundant' };
            } else if (this.findActiveByValue(input.scope, valueDigest)) {
                return { status: 'redundant' };
            }

            const dedupeKey = this.digest(
                'content',
                JSON.stringify([
                    input.extractor,
                    input.scope,
                    memoryId,
                    baseRevision,
                    input.kind,
                    normalizeForDigest(input.value),
                    evidence.map((item) => item.locator).sort()
                ])
            );
            const existing = this.db
                .prepare('SELECT id FROM memory_candidate WHERE dedupe_key = ?')
                .get(dedupeKey);
            if (existing) {
                const id = z.object({ id: z.string() }).parse(existing).id;
                return { status: 'duplicate', candidate: this.candidateView(id) };
            }
            const id = `cand_${randomUUID()}`;
            this.db
                .prepare(
                    `INSERT INTO memory_candidate(id, scope_id, memory_id, base_revision, kind, subject,
                        predicate, exclusive, value, value_digest, status, reason, proposed_by,
                        extractor, dedupe_key, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`
                )
                .run(
                    id,
                    input.scope,
                    memoryId,
                    baseRevision,
                    input.kind,
                    nullable(input.subject),
                    nullable(input.predicate),
                    input.exclusive ? 1 : 0,
                    input.value,
                    valueDigest,
                    input.reason,
                    actor.principal,
                    input.extractor,
                    dedupeKey,
                    this.iso()
                );
            for (const item of evidence) {
                const evidenceId = this.insertEvidence(input.scope, item);
                this.db
                    .prepare(
                        'INSERT INTO candidate_evidence(candidate_id, evidence_id) VALUES (?, ?)'
                    )
                    .run(id, evidenceId);
            }
            return { status: 'pending', candidate: this.candidateView(id), created: true };
        });
        if (result.created && result.candidate)
            this.emit({
                type: 'candidate',
                candidateId: result.candidate.id,
                scopes: [result.candidate.scope]
            });
        return { status: result.status, candidate: result.candidate };
    }

    public listCandidates(status: CandidateStatus = 'pending'): MemoryCandidateView[] {
        return this.db
            .prepare(`${CANDIDATE_SELECT} WHERE c.status = ? ORDER BY c.created_at, c.id`)
            .all(status)
            .map((row) => toCandidateView(CandidateRow.parse(row)));
    }

    public getCandidate(id: string): MemoryCandidateView {
        return this.candidateView(CandidateId.parse(id));
    }

    /**
     * Owner approval. Refuses (and marks stale) a candidate whose base revision is no longer
     * current, so a replayed or late proposal cannot overwrite a concurrent owner correction.
     */
    public acceptCandidate(actor: MemoryActor, id: string): MemorySummary {
        this.assertOwnerWriter(actor);
        const candidateId = this.parseCandidateId(id);
        const createdBy = actorLabel(actor);
        const outcome = this.transaction(
            (): { memoryId: string; created: boolean } | { stale: true } => {
                const candidate = this.requirePendingCandidate(candidateId);
                const value = candidate.value ?? '';
                const options = {
                    certainty: 'confirmed' as const,
                    sourceKind: 'learned' as const,
                    sourceLabel: 'learned',
                    createdBy
                };
                let memoryId: string;
                let revision: number;
                let created = false;
                if (candidate.memory_id !== null) {
                    const state = this.loadState(candidate.memory_id);
                    if (!state || state.status !== 'active') return this.markStale(candidateId);
                    if (state.current_revision !== candidate.base_revision)
                        return this.markStale(candidateId);
                    this.appendRevision(state, value, { ...options, pinned: state.pinned === 1 });
                    memoryId = state.id;
                    revision = state.current_revision + 1;
                } else {
                    const exclusive =
                        candidate.exclusive === 1 && candidate.subject && candidate.predicate
                            ? this.findActiveExclusive(
                                  candidate.scope_id,
                                  candidate.subject,
                                  candidate.predicate
                              )
                            : null;
                    if (exclusive) return this.markStale(candidateId);
                    const duplicate = this.findActiveByValue(
                        candidate.scope_id,
                        candidate.value_digest ?? ''
                    );
                    if (duplicate) {
                        memoryId = duplicate.id;
                        revision = duplicate.current_revision;
                    } else {
                        memoryId = this.insertMemory({
                            scope: candidate.scope_id,
                            kind: candidate.kind,
                            subject: candidate.subject ?? undefined,
                            predicate: candidate.predicate ?? undefined,
                            exclusive: candidate.exclusive === 1,
                            pinned: false,
                            value,
                            ...options
                        });
                        revision = 1;
                        created = true;
                    }
                }
                this.db
                    .prepare(
                        `INSERT OR IGNORE INTO memory_evidence(memory_id, revision, evidence_id)
                     SELECT ?, ?, evidence_id FROM candidate_evidence WHERE candidate_id = ?`
                    )
                    .run(memoryId, revision, candidateId);
                this.db
                    .prepare(
                        "UPDATE memory_candidate SET status = 'accepted', decided_at = ? WHERE id = ?"
                    )
                    .run(this.iso(), candidateId);
                if (candidate.exclusive === 1)
                    this.db
                        .prepare(
                            `UPDATE memory_candidate SET status = 'stale', decided_at = ?
                         WHERE status = 'pending' AND id <> ? AND scope_id = ? AND exclusive = 1
                           AND subject = ? AND predicate = ?`
                        )
                        .run(
                            this.iso(),
                            candidateId,
                            candidate.scope_id,
                            candidate.subject,
                            candidate.predicate
                        );
                return { memoryId, created };
            }
        );
        if ('stale' in outcome)
            throw new LedgerError(
                'conflict',
                'Memory changed since this suggestion was made; review it again'
            );
        const memory = this.get(outcome.memoryId);
        this.emit({
            type: outcome.created ? 'remembered' : 'corrected',
            memoryId: memory.id,
            candidateId,
            by: createdBy,
            scopes: [memory.scope]
        });
        return memory;
    }

    /** Owner refusal. Clears the proposed text and suppresses relearning the same value. */
    public declineCandidate(actor: MemoryActor, id: string): void {
        this.assertOwnerWriter(actor);
        const candidateId = this.parseCandidateId(id);
        const scope = this.transaction(() => {
            const candidate = this.requirePendingCandidate(candidateId);
            const epoch = this.scopeEpoch(candidate.scope_id);
            this.db
                .prepare(
                    `INSERT OR IGNORE INTO suppression(scope_id, target, digest, reason, policy_epoch, created_at)
                     VALUES (?, 'value', ?, 'declined', ?, ?)`
                )
                .run(candidate.scope_id, candidate.value_digest, epoch, this.iso());
            this.db
                .prepare(
                    `UPDATE memory_candidate SET status = 'declined', value = NULL, value_digest = NULL,
                     subject = NULL, predicate = NULL, decided_at = ? WHERE id = ?`
                )
                .run(this.iso(), candidateId);
            const evidence = this.candidateEvidenceIds([candidateId]);
            this.db
                .prepare('DELETE FROM candidate_evidence WHERE candidate_id = ?')
                .run(candidateId);
            this.deleteOrphanEvidence(evidence);
            return candidate.scope_id;
        });
        this.emit({ type: 'candidate', candidateId, scopes: [scope] });
    }

    // ── Scoped recall ──

    /** Scopes this reader may see. Deny by default; a project is never inferred. */
    public scopesFor(reader: MemoryReader): string[] {
        if (reader.private) return [];
        if (reader.principal !== 'owner')
            return [
                ...new Set((reader.grantedScopes ?? []).map((scope) => MemoryScope.parse(scope)))
            ];
        if (reader.project === undefined) return [PERSONAL_SCOPE];
        const project = MemoryScope.parse(reader.project);
        if (project === PERSONAL_SCOPE) return [PERSONAL_SCOPE];
        const row = this.db
            .prepare('SELECT id, includes_personal, epoch FROM scope WHERE id = ?')
            .get(project);
        const includesPersonal = row ? ScopeRow.parse(row).includes_personal === 1 : true;
        return includesPersonal ? [project, PERSONAL_SCOPE] : [project];
    }

    /**
     * Bounded evidence packet. Scope and validity filters run inside the candidate SQL, before
     * ranking and limiting, so another scope's rows never compete for or leak into the packet.
     */
    public recall(reader: MemoryReader, query: string, options: RecallOptions = {}): RecallPacket {
        const generation = this.generation();
        if (reader.private)
            return { generation, scopes: [], items: [], truncated: false, reason: 'private' };
        const scopes = this.scopesFor(reader);
        if (scopes.length === 0)
            return { generation, scopes, items: [], truncated: false, reason: 'no-scope' };
        const match = buildRecallQuery(query);
        if (match === null)
            return { generation, scopes, items: [], truncated: false, reason: 'no-query' };
        const asOf = (options.asOf ?? this.now()).toISOString();
        const budget = RECALL_BUDGETS[options.budget ?? 'routine'];
        const kinds = options.filter ? JSON.stringify(options.filter.kinds) : null;
        const rows = this.db
            .prepare(
                `SELECT m.id, m.kind, m.scope_id, m.pinned, m.value_digest, m.current_revision,
                        r.value, r.certainty, r.source_label, r.recorded_at,
                        bm25(memory_fts, 0, 0, 0, 3.0, 3.0, 1.0) AS score
                 FROM memory_fts f
                 JOIN memory m ON m.id = f.memory_id AND m.current_revision = f.revision
                 JOIN memory_revision r ON r.memory_id = m.id AND r.revision = m.current_revision
                 WHERE memory_fts MATCH ?
                   AND f.scope_id IN (SELECT value FROM json_each(?))
                   AND (? IS NULL OR m.kind IN (SELECT value FROM json_each(?)))
                   AND m.status = 'active'
                   AND (r.valid_from IS NULL OR r.valid_from <= ?)
                   AND (r.valid_to IS NULL OR r.valid_to > ?)
                   AND (r.expires_at IS NULL OR r.expires_at > ?)
                 ORDER BY score LIMIT ${RECALL_POOL}`
            )
            .all(match, JSON.stringify(scopes), kinds, kinds, asOf, asOf, asOf)
            .map((row) => RecallRow.parse(row));
        const project = scopes.find((scope) => scope !== PERSONAL_SCOPE);
        const phrase = normalizeForDigest(query);
        const ranked = rows
            .map((row) => {
                let score = -row.score;
                if (row.pinned === 1) score *= 1.5;
                if (row.certainty === 'confirmed') score *= 1.25;
                if (project !== undefined && row.scope_id === project) score *= 1.2;
                if (row.kind === 'episode') score *= row.certainty === 'confirmed' ? 0.8 : 0.5;
                if (phrase.length > 3 && normalizeForDigest(row.value).includes(phrase))
                    score *= 1.3;
                return { row, score };
            })
            .sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id));
        const seen = new Set<string>();
        const items: RecallItem[] = [];
        let chars = 0;
        // Filtering a full candidate pool cannot establish that a fact is unique.
        let truncated = !!options.filter && rows.length === RECALL_POOL;
        for (const { row, score } of ranked) {
            if (options.filter && !options.filter.matches(row.value)) continue;
            if (options.unprompted && row.kind === 'episode' && row.certainty === 'imported') {
                const { asked, found } = sharedFacts(query, row.value);
                if (found < Math.min(3, Math.max(2, Math.ceil(asked / 2)))) continue;
            }
            if (seen.has(row.value_digest)) continue;
            seen.add(row.value_digest);
            if (items.length >= budget.items || chars + row.value.length > budget.chars) {
                truncated = true;
                continue;
            }
            chars += row.value.length;
            items.push({
                memoryId: row.id,
                kind: row.kind,
                scope: row.scope_id,
                value: row.value,
                revision: row.current_revision,
                source: row.source_label,
                certainty: row.certainty,
                recordedAt: row.recorded_at,
                pinned: row.pinned === 1,
                score: Math.round(score * 1_000) / 1_000
            });
        }
        return {
            generation,
            scopes,
            items,
            truncated,
            reason: items.length > 0 ? 'ok' : 'no-match'
        };
    }

    /**
     * What TARS always knows about the owner: pinned memories, the profile that was imported from
     * USER.md and MEMORY.md, and everything the owner confirmed except dated notes. When it does
     * not all fit, the newest confirmed facts win. Its key changes whenever a projected revision or
     * a scope epoch changes, so a correction or forget invalidates cached prompts immediately.
     */
    public projection(reader: MemoryReader): MemoryProjection {
        const scopes = this.scopesFor(reader);
        const asOf = this.iso();
        const rows =
            scopes.length === 0
                ? []
                : this.db
                      .prepare(
                          `${SUMMARY_SELECT}
                           WHERE m.status = 'active' AND m.scope_id IN (SELECT value FROM json_each(?))
                             AND (m.pinned = 1
                                  OR (r.certainty = 'confirmed' AND m.kind <> 'episode')
                                  OR r.source_label IN (SELECT value FROM json_each(?)))
                             AND (r.valid_from IS NULL OR r.valid_from <= ?)
                             AND (r.valid_to IS NULL OR r.valid_to > ?)
                             AND (r.expires_at IS NULL OR r.expires_at > ?)
                           ORDER BY m.pinned DESC, m.kind IN ('preference', 'constraint') DESC,
                             r.certainty = 'imported' DESC, m.updated_at DESC, m.id
                           LIMIT ${PROJECTION_ITEMS}`
                      )
                      .all(
                          JSON.stringify(scopes),
                          JSON.stringify(PROFILE_SOURCES),
                          asOf,
                          asOf,
                          asOf
                      )
                      .map((row) => toSummary(SummaryRow.parse(row)));
        const items: MemorySummary[] = [];
        let chars = 0;
        for (const item of rows) {
            if (chars + item.value.length > PROJECTION_CHARS) continue;
            chars += item.value.length;
            items.push(item);
        }
        const epochs = scopes.map((scope) => `${scope}@${this.scopeEpoch(scope)}`);
        const key = this.digest(
            'content',
            JSON.stringify([epochs, items.map((item) => `${item.id}@${item.revision}`)])
        ).slice(0, 32);
        const markdown =
            items.length === 0
                ? ''
                : `## Remembered (${scopes.join(', ')})\n\n${items
                      .map((item) => `- ${item.value.replace(/\s*\n\s*/g, ' ')} _(${item.kind})_`)
                      .join('\n')}`;
        return { key, scopes, items, markdown };
    }

    // ── Import seam ──

    /**
     * Runs `apply` inside one ledger transaction for a legacy import batch. In dry-run mode the
     * transaction is always rolled back, so the report reflects exactly what a real run would do.
     */
    public runImportBatch<T>(
        importerVersion: number,
        dryRun: boolean,
        apply: (context: LedgerImportContext) => T,
        report: (result: T) => unknown
    ): { result: T; batchId: string | null } {
        const batchId = `batch_${randomUUID()}`;
        const startedAt = this.iso();
        this.beginTransaction();
        let result: T;
        try {
            this.db
                .prepare(
                    `INSERT INTO migration_batch(id, importer_version, started_at, finished_at, report)
                     VALUES (?, ?, ?, ?, '{}')`
                )
                .run(batchId, importerVersion, startedAt, startedAt);
            result = apply(this.importContext(batchId));
            this.db
                .prepare('UPDATE migration_batch SET finished_at = ?, report = ? WHERE id = ?')
                .run(this.iso(), JSON.stringify(report(result)), batchId);
            if (dryRun) {
                this.rollbackTransaction();
                return { result, batchId: null };
            }
            this.bumpGeneration();
            this.commitTransaction();
        } catch (error) {
            this.rollbackTransaction();
            throw error;
        }
        this.emit({ type: 'imported', scopes: [PERSONAL_SCOPE] });
        return { result, batchId };
    }

    private importContext(batchId: string): LedgerImportContext {
        return {
            digest: (purpose, text) => this.digest(purpose, text),
            hasMigrationItem: (version, source, locatorDigest, contentDigest) =>
                this.db
                    .prepare(
                        `SELECT 1 FROM migration_item WHERE importer_version = ? AND source_kind = ?
                         AND locator_digest = ? AND content_digest = ?`
                    )
                    .get(version, source, locatorDigest, contentDigest) !== undefined,
            priorImportDestination: (version, source, locatorDigest) => {
                const rows = this.db
                    .prepare(
                        `SELECT i.destination FROM migration_item i
                         JOIN migration_batch b ON b.id = i.batch_id
                         JOIN memory m ON m.id = i.destination AND m.status = 'active'
                         WHERE i.importer_version = ? AND i.source_kind = ? AND i.locator_digest = ?
                           AND i.disposition IN ('imported', 'merged')
                         ORDER BY b.started_at DESC LIMIT 1`
                    )
                    .all(version, source, locatorDigest);
                return rows.length > 0 ? DestinationRow.parse(rows[0]).destination : null;
            },
            isSuppressed: (scope, target, digest) => this.isSuppressed(scope, target, digest),
            activeByValue: (scope, valueDigest) => {
                const row = this.findActiveByValue(scope, valueDigest);
                return row ? { id: row.id, revision: row.current_revision } : null;
            },
            activeExclusive: (scope, subject, predicate) => {
                const row = this.findActiveExclusive(scope, subject, predicate);
                return row
                    ? {
                          id: row.id,
                          revision: row.current_revision,
                          valueDigest: row.value_digest ?? ''
                      }
                    : null;
            },
            memoryState: (id) => {
                const state = this.loadState(id);
                return {
                    revision: state?.current_revision ?? 0,
                    valueDigest: state?.value_digest ?? null,
                    active: state?.status === 'active'
                };
            },
            createMemory: (input, evidence) => {
                this.ensureScope(input.scope);
                const id = this.insertMemory({
                    ...input,
                    pinned: false,
                    certainty: 'imported',
                    sourceKind: 'import',
                    createdBy: 'importer'
                });
                this.linkImportEvidence(id, 1, input.scope, evidence);
                return id;
            },
            linkEvidence: (memoryId, evidence) => {
                const state = this.requireActive(memoryId);
                this.linkImportEvidence(memoryId, state.current_revision, state.scope_id, evidence);
            },
            createCandidate: (input, evidence) => {
                this.ensureScope(input.scope);
                const id = `cand_${randomUUID()}`;
                this.db
                    .prepare(
                        `INSERT INTO memory_candidate(id, scope_id, memory_id, base_revision, kind,
                            subject, predicate, exclusive, value, value_digest, status, reason,
                            proposed_by, extractor, dedupe_key, created_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'importer', ?, ?, ?)`
                    )
                    .run(
                        id,
                        input.scope,
                        nullable(input.memoryId),
                        nullable(input.baseRevision),
                        input.kind,
                        nullable(input.subject),
                        nullable(input.predicate),
                        input.exclusive ? 1 : 0,
                        input.value,
                        this.digest('value', input.value),
                        input.reason,
                        input.sourceLabel,
                        this.digest(
                            'content',
                            JSON.stringify([
                                'import',
                                evidence.locatorDigest,
                                evidence.contentDigest
                            ])
                        ),
                        this.iso()
                    );
                const evidenceId = this.insertImportEvidence(input.scope, evidence);
                this.db
                    .prepare(
                        'INSERT INTO candidate_evidence(candidate_id, evidence_id) VALUES (?, ?)'
                    )
                    .run(id, evidenceId);
                return id;
            },
            recordItem: (item) => {
                this.db
                    .prepare(
                        `INSERT INTO migration_item(importer_version, source_kind, locator_digest,
                            content_digest, batch_id, disposition, destination, reason)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
                    )
                    .run(
                        item.version,
                        item.source,
                        item.locatorDigest,
                        item.contentDigest,
                        batchId,
                        item.disposition,
                        item.destination,
                        item.reason
                    );
            }
        };
    }

    // ── Internals ──

    /** Keyed digest: content-free, not comparable across ledgers. */
    private digest(purpose: 'locator' | 'content' | 'value', text: string): string {
        const normalized = purpose === 'value' ? normalizeForDigest(text) : text;
        return createHmac('sha256', this.salt).update(`${purpose}\0${normalized}`).digest('hex');
    }

    private iso(): string {
        return this.now().toISOString();
    }

    private beginTransaction(): void {
        if (this.inTransaction) throw new Error('Memory ledger transactions do not nest');
        this.db.exec('BEGIN IMMEDIATE');
        this.inTransaction = true;
    }

    private commitTransaction(): void {
        this.db.exec('COMMIT');
        this.inTransaction = false;
    }

    private rollbackTransaction(): void {
        if (!this.inTransaction) return;
        this.db.exec('ROLLBACK');
        this.inTransaction = false;
    }

    /** Write transaction; bumps the ledger generation before commit. */
    private transaction<T>(fn: () => T): T {
        this.beginTransaction();
        try {
            const result = fn();
            this.bumpGeneration();
            this.commitTransaction();
            return result;
        } catch (error) {
            this.rollbackTransaction();
            throw error;
        }
    }

    private bumpGeneration(): void {
        this.db
            .prepare(
                "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'generation'"
            )
            .run();
    }

    private emit(change: Omit<MemoryChange, 'generation'>): number {
        const generation = this.generation();
        for (const listener of [...this.listeners]) {
            try {
                listener({ ...change, generation });
            } catch {
                // A listener failure must not report a committed write as failed.
            }
        }
        return generation;
    }

    private assertOwnerWriter(actor: MemoryActor): void {
        if (actor.principal !== 'owner')
            throw new LedgerError('forbidden', 'Only the owner can change memory directly');
        if (actor.private)
            throw new LedgerError('forbidden', 'Private sessions do not save memory');
    }

    private parseId(id: string): string {
        const parsed = MemoryId.safeParse(id);
        if (!parsed.success) throw new LedgerError('not_found', 'Memory not found');
        return parsed.data;
    }

    private parseCandidateId(id: string): string {
        const parsed = CandidateId.safeParse(id);
        if (!parsed.success) throw new LedgerError('not_found', 'Suggestion not found');
        return parsed.data;
    }

    private assertRevision(state: MemoryStateRow, expected: number): void {
        if (state.current_revision !== expected)
            throw new LedgerError(
                'conflict',
                `Memory changed: current revision is ${state.current_revision}`
            );
    }

    private ensureScope(scope: string): void {
        this.db
            .prepare('INSERT OR IGNORE INTO scope(id, created_at) VALUES (?, ?)')
            .run(MemoryScope.parse(scope), this.iso());
    }

    private scopeEpoch(scope: string): number {
        const row = this.db
            .prepare('SELECT id, includes_personal, epoch FROM scope WHERE id = ?')
            .get(scope);
        return row ? ScopeRow.parse(row).epoch : 1;
    }

    private bumpScopeEpoch(scope: string): number {
        this.db.prepare('UPDATE scope SET epoch = epoch + 1 WHERE id = ?').run(scope);
        return this.scopeEpoch(scope);
    }

    private loadState(id: string): MemoryStateRow | null {
        const row = this.db
            .prepare(
                `SELECT id, scope_id, kind, subject, predicate, exclusive, pinned, status, value_digest,
                        current_revision FROM memory WHERE id = ?`
            )
            .get(id);
        return row ? MemoryStateRow.parse(row) : null;
    }

    private requireActive(id: string): MemoryStateRow {
        const state = this.loadState(id);
        if (!state || state.status !== 'active')
            throw new LedgerError('not_found', 'Memory not found');
        return state;
    }

    private currentRevision(state: MemoryStateRow): z.infer<typeof RevisionRow> {
        return RevisionRow.parse(
            this.db
                .prepare(
                    `SELECT revision, value, certainty, source_label, created_by, recorded_at, valid_from,
                            valid_to, expires_at, supersedes
                     FROM memory_revision WHERE memory_id = ? AND revision = ?`
                )
                .get(state.id, state.current_revision)
        );
    }

    private findActiveExclusive(
        scope: string,
        subject: string,
        predicate: string
    ): MemoryStateRow | null {
        const row = this.db
            .prepare(
                `SELECT id, scope_id, kind, subject, predicate, exclusive, pinned, status, value_digest,
                        current_revision FROM memory
                 WHERE scope_id = ? AND subject = ? AND predicate = ? AND exclusive = 1
                   AND status = 'active'`
            )
            .get(scope, subject, predicate);
        return row ? MemoryStateRow.parse(row) : null;
    }

    private findActiveByValue(
        scope: string,
        valueDigest: string
    ): z.infer<typeof IdRevisionRow> | null {
        const row = this.db
            .prepare(
                `SELECT id, current_revision FROM memory
                 WHERE scope_id = ? AND value_digest = ? AND status = 'active'
                 ORDER BY created_at, id LIMIT 1`
            )
            .get(scope, valueDigest);
        return row ? IdRevisionRow.parse(row) : null;
    }

    private isSuppressed(scope: string, target: 'value' | 'locator', digest: string): boolean {
        return (
            this.db
                .prepare(
                    'SELECT 1 FROM suppression WHERE scope_id = ? AND target = ? AND digest = ?'
                )
                .get(scope, target, digest) !== undefined
        );
    }

    private insertMemory(input: {
        scope: string;
        kind: MemoryKind;
        subject?: string;
        predicate?: string;
        exclusive: boolean;
        pinned: boolean;
        value: string;
        certainty: MemoryCertainty;
        sourceKind: MemorySourceKind;
        sourceLabel: string;
        createdBy: string;
        validFrom?: string;
        validTo?: string;
        expiresAt?: string;
    }): string {
        const id = `mem_${randomUUID()}`;
        const at = this.iso();
        this.db
            .prepare(
                `INSERT INTO memory(id, scope_id, kind, subject, predicate, exclusive, pinned, status,
                    value_digest, current_revision, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, 1, ?, ?)`
            )
            .run(
                id,
                input.scope,
                input.kind,
                nullable(input.subject),
                nullable(input.predicate),
                input.exclusive ? 1 : 0,
                input.pinned ? 1 : 0,
                this.digest('value', input.value),
                at,
                at
            );
        this.insertRevisionRow(id, 1, null, input);
        this.reindex(id, input.scope, 1, input.subject, input.predicate, input.value);
        return id;
    }

    private appendRevision(
        state: MemoryStateRow,
        value: string,
        options: {
            certainty: MemoryCertainty;
            sourceKind: MemorySourceKind;
            sourceLabel: string;
            createdBy: string;
            pinned: boolean;
            validFrom?: string;
            validTo?: string;
            expiresAt?: string;
        }
    ): void {
        const revision = state.current_revision + 1;
        this.insertRevisionRow(state.id, revision, state.current_revision, { ...options, value });
        const changed = this.db
            .prepare(
                `UPDATE memory SET current_revision = ?, value_digest = ?, pinned = ?, updated_at = ?
                 WHERE id = ? AND current_revision = ? AND status = 'active'`
            )
            .run(
                revision,
                this.digest('value', value),
                options.pinned ? 1 : 0,
                this.iso(),
                state.id,
                state.current_revision
            );
        if (Number(changed.changes) !== 1)
            throw new LedgerError('conflict', 'Memory changed during the update');
        this.db
            .prepare(
                `UPDATE memory_candidate SET status = 'stale', decided_at = ?
                 WHERE memory_id = ? AND status = 'pending' AND base_revision < ?`
            )
            .run(this.iso(), state.id, revision);
        this.reindex(
            state.id,
            state.scope_id,
            revision,
            state.subject ?? undefined,
            state.predicate ?? undefined,
            value
        );
    }

    private insertRevisionRow(
        memoryId: string,
        revision: number,
        supersedes: number | null,
        input: {
            value: string;
            certainty: MemoryCertainty;
            sourceKind: MemorySourceKind;
            sourceLabel: string;
            createdBy: string;
            validFrom?: string;
            validTo?: string;
            expiresAt?: string;
        }
    ): void {
        if (input.validFrom && input.validTo && input.validFrom >= input.validTo)
            throw new LedgerError('invalid', 'validTo must be after validFrom');
        this.db
            .prepare(
                `INSERT INTO memory_revision(memory_id, revision, value, certainty, source_kind,
                    source_label, created_by, recorded_at, valid_from, valid_to, expires_at, supersedes)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
                memoryId,
                revision,
                input.value,
                input.certainty,
                input.sourceKind,
                input.sourceLabel,
                input.createdBy,
                this.iso(),
                nullable(input.validFrom),
                nullable(input.validTo),
                nullable(input.expiresAt),
                supersedes
            );
    }

    private reindex(
        memoryId: string,
        scope: string,
        revision: number,
        subject: string | undefined,
        predicate: string | undefined,
        value: string
    ): void {
        this.db.prepare('DELETE FROM memory_fts WHERE memory_id = ?').run(memoryId);
        this.db
            .prepare(
                `INSERT INTO memory_fts(memory_id, scope_id, revision, subject, predicate, value)
                 VALUES (?, ?, ?, ?, ?, ?)`
            )
            .run(memoryId, scope, revision, subject ?? '', predicate ?? '', value);
    }

    private insertEvidence(scope: string, input: z.output<typeof EvidenceInput>): string {
        const id = `ev_${randomUUID()}`;
        this.db
            .prepare(
                `INSERT INTO evidence(id, scope_id, origin_class, locator, locator_digest, excerpt,
                    excerpt_start, excerpt_end, content_digest, observed_at, source_zone, recorded_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
                id,
                scope,
                input.origin,
                input.locator,
                this.digest('locator', input.locator),
                nullable(input.excerpt),
                nullable(input.excerptStart),
                nullable(input.excerptEnd),
                input.excerpt === undefined ? null : this.digest('content', input.excerpt),
                nullable(input.observedAt),
                nullable(input.sourceZone),
                this.iso()
            );
        return id;
    }

    private insertImportEvidence(scope: string, evidence: ImportEvidence): string {
        const id = `ev_${randomUUID()}`;
        this.db
            .prepare(
                `INSERT INTO evidence(id, scope_id, origin_class, locator, locator_digest, excerpt,
                    excerpt_start, excerpt_end, content_digest, observed_at, source_zone, recorded_at)
                 VALUES (?, ?, 'import', ?, ?, NULL, ?, ?, ?, ?, ?, ?)`
            )
            .run(
                id,
                scope,
                evidence.locator,
                evidence.locatorDigest,
                nullable(evidence.excerptStart),
                nullable(evidence.excerptEnd),
                evidence.contentDigest,
                nullable(evidence.observedAt),
                nullable(evidence.sourceZone),
                this.iso()
            );
        return id;
    }

    private linkImportEvidence(
        memoryId: string,
        revision: number,
        scope: string,
        evidence: ImportEvidence
    ): void {
        const evidenceId = this.insertImportEvidence(scope, evidence);
        this.db
            .prepare(
                'INSERT INTO memory_evidence(memory_id, revision, evidence_id) VALUES (?, ?, ?)'
            )
            .run(memoryId, revision, evidenceId);
    }

    private linkOwnerEvidence(
        memoryId: string,
        revision: number,
        scope: string,
        evidence: readonly z.output<typeof EvidenceInput>[]
    ): void {
        for (const item of evidence) {
            const evidenceId = this.insertEvidence(scope, item);
            this.db
                .prepare(
                    'INSERT INTO memory_evidence(memory_id, revision, evidence_id) VALUES (?, ?, ?)'
                )
                .run(memoryId, revision, evidenceId);
        }
    }

    private candidateEvidenceIds(candidateIds: readonly string[]): string[] {
        if (candidateIds.length === 0) return [];
        return this.db
            .prepare(
                `SELECT evidence_id AS value FROM candidate_evidence
                 WHERE candidate_id IN (SELECT value FROM json_each(?))`
            )
            .all(JSON.stringify(candidateIds))
            .map((row) => z.object({ value: z.string() }).parse(row).value);
    }

    /** Clears plaintext of every candidate tied to a forgotten memory or value. */
    private withdrawCandidates(scope: string, memoryId: string, valueDigests: string[]): void {
        const ids = this.db
            .prepare(
                `SELECT id AS value FROM memory_candidate
                 WHERE memory_id = ? OR (scope_id = ? AND value_digest IN (SELECT value FROM json_each(?)))`
            )
            .all(memoryId, scope, JSON.stringify(valueDigests))
            .map((row) => z.object({ value: z.string() }).parse(row).value);
        if (ids.length === 0) return;
        const evidence = this.candidateEvidenceIds(ids);
        const idList = JSON.stringify(ids);
        this.db
            .prepare(
                `UPDATE memory_candidate SET status = 'withdrawn', value = NULL, value_digest = NULL,
                    subject = NULL, predicate = NULL, decided_at = coalesce(decided_at, ?)
                 WHERE id IN (SELECT value FROM json_each(?))`
            )
            .run(this.iso(), idList);
        this.db
            .prepare(
                'DELETE FROM candidate_evidence WHERE candidate_id IN (SELECT value FROM json_each(?))'
            )
            .run(idList);
        this.deleteOrphanEvidence(evidence);
    }

    private deleteOrphanEvidence(evidenceIds: readonly string[]): void {
        if (evidenceIds.length === 0) return;
        this.db
            .prepare(
                `DELETE FROM evidence WHERE id IN (SELECT value FROM json_each(?))
                   AND id NOT IN (SELECT evidence_id FROM memory_evidence)
                   AND id NOT IN (SELECT evidence_id FROM candidate_evidence)`
            )
            .run(JSON.stringify(evidenceIds));
    }

    private candidateView(id: string): MemoryCandidateView {
        const row = this.db.prepare(`${CANDIDATE_SELECT} WHERE c.id = ?`).get(id);
        if (!row) throw new LedgerError('not_found', 'Suggestion not found');
        return toCandidateView(CandidateRow.parse(row));
    }

    private requirePendingCandidate(id: string): CandidateRow {
        const row = this.db.prepare(`${CANDIDATE_SELECT} WHERE c.id = ?`).get(id);
        if (!row) throw new LedgerError('not_found', 'Suggestion not found');
        const candidate = CandidateRow.parse(row);
        if (candidate.status !== 'pending')
            throw new LedgerError('conflict', `Suggestion is already ${candidate.status}`);
        return candidate;
    }

    private markStale(candidateId: string): { stale: true } {
        this.db
            .prepare("UPDATE memory_candidate SET status = 'stale', decided_at = ? WHERE id = ?")
            .run(this.iso(), candidateId);
        return { stale: true };
    }

    private toEvidenceView(row: z.infer<typeof EvidenceRow>): EvidenceView {
        let available: boolean | null = null;
        if (row.origin_class === 'import' && row.locator !== null && this.home !== null) {
            const relative = row.locator.split('#')[0];
            if (!path.isAbsolute(relative) && !relative.split(/[\\/]/).includes('..'))
                available = fs.existsSync(path.join(this.home, relative));
        }
        return {
            id: row.id,
            origin: row.origin_class,
            locator: row.locator,
            excerpt: row.excerpt,
            observedAt: row.observed_at,
            sourceZone: row.source_zone,
            available
        };
    }

    /** @internal Count helper for tests and diagnostics; never returns content. */
    public countRows(
        table: 'memory' | 'memory_candidate' | 'evidence' | 'suppression' | 'migration_item'
    ): number {
        return CountRow.parse(this.db.prepare(`SELECT count(*) AS count FROM ${table}`).get())
            .count;
    }
}

const SUMMARY_SELECT = `SELECT m.id, m.kind, m.scope_id, m.current_revision, r.value, r.source_label
    FROM memory m JOIN memory_revision r ON r.memory_id = m.id AND r.revision = m.current_revision`;

const CANDIDATE_SELECT = `SELECT c.id, c.scope_id, c.memory_id, c.base_revision, c.kind, c.subject,
        c.predicate, c.exclusive, c.value, c.value_digest, c.status, c.reason, c.proposed_by,
        c.extractor, c.created_at, r.value AS current_value
    FROM memory_candidate c
    LEFT JOIN memory m ON m.id = c.memory_id AND m.status = 'active'
    LEFT JOIN memory_revision r ON r.memory_id = m.id AND r.revision = m.current_revision`;

function toSummary(row: z.infer<typeof SummaryRow>): MemorySummary {
    return {
        id: row.id,
        kind: row.kind,
        value: row.value,
        scope: row.scope_id,
        source: row.source_label,
        revision: row.current_revision
    };
}

function toCandidateView(row: CandidateRow): MemoryCandidateView {
    return {
        id: row.id,
        scope: row.scope_id,
        kind: row.kind,
        value: row.value,
        memoryId: row.memory_id,
        baseRevision: row.base_revision,
        currentValue: row.current_value,
        reason: row.reason,
        status: row.status,
        proposedBy: row.proposed_by,
        extractor: row.extractor,
        createdAt: row.created_at
    };
}

function actorLabel(actor: MemoryActor): string {
    return actor.label ? `${actor.principal}:${actor.label.slice(0, 80)}` : actor.principal;
}

// ── Per-home registry ─────────────────────────────────

/** Canonical ledger location inside a Tars home. */
export function memoryLedgerPath(home: string): string {
    return path.join(home, 'data', 'memory-ledger.db');
}

const openLedgers = new Map<string, MemoryLedger>();

/** Single writer per process and database: every adapter must obtain the ledger here. */
export function openMemoryLedger(
    home: string,
    options: Omit<MemoryLedgerOptions, 'home'> = {}
): MemoryLedger {
    const filename = path.resolve(memoryLedgerPath(home));
    const existing = openLedgers.get(filename);
    if (existing) return existing;
    const ledger = new MemoryLedger(filename, { ...options, home: path.resolve(home) });
    openLedgers.set(filename, ledger);
    return ledger;
}

export function closeMemoryLedgers(): void {
    for (const ledger of openLedgers.values()) ledger.close();
    openLedgers.clear();
}

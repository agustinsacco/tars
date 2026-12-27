import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { PERSONAL_SCOPE, type MemoryKind } from './ledger-schema.js';
import {
    MemoryLedger,
    memoryLedgerPath,
    openMemoryLedger,
    type ImportEvidence,
    type ImportMemoryInput,
    type LedgerImportContext
} from './ledger-service.js';

/**
 * Non-destructive, idempotent import of legacy memory into the ledger.
 *
 * Sources are only read, never modified. Each source unit gets exactly one disposition per
 * importer version, keyed by keyed digests of its locator and content, so rerunning the same
 * inputs creates nothing new. Imports are `imported` certainty, never owner-confirmed; values that
 * conflict with each other or with current memory become reviewable candidates. Reports contain
 * aggregate counts only, never content.
 */

export const LEGACY_IMPORTER_VERSION = 1;

export type LegacySource = 'facts' | 'workspace-user' | 'workspace-memory' | 'notes';
const LEGACY_SOURCES: readonly LegacySource[] = [
    'facts',
    'workspace-user',
    'workspace-memory',
    'notes'
];

export interface LegacyDispositionCounts {
    readonly units: number;
    readonly imported: number;
    readonly merged: number;
    readonly quarantined: number;
    readonly excluded: number;
    readonly invalid: number;
    /** Already recorded by an earlier run of this importer version. */
    readonly unchanged: number;
}

export interface LegacySourceReport extends LegacyDispositionCounts {
    readonly source: LegacySource;
    readonly present: boolean;
}

export interface LegacyDeferredSource {
    readonly source: 'identity' | 'heartbeat' | 'chats' | 'knowledge-index';
    readonly present: boolean;
    readonly files: number;
    readonly reason: string;
}

export interface LegacyImportReport {
    readonly importerVersion: number;
    readonly dryRun: boolean;
    /** Null for dry runs: nothing was committed. */
    readonly batchId: string | null;
    readonly sources: readonly LegacySourceReport[];
    readonly totals: LegacyDispositionCounts;
    /** Every unit has exactly one disposition. */
    readonly balanced: boolean;
    /** Every source file read has the same bytes after the run as before it. */
    readonly originalsUnchanged: boolean;
    readonly deferred: readonly LegacyDeferredSource[];
}

/** One importable source unit. `value === null` marks an invalid unit. */
interface LegacyUnit {
    readonly source: LegacySource;
    readonly locator: string;
    readonly content: string;
    readonly kind: MemoryKind;
    readonly value: string | null;
    readonly invalidReason?: string;
    readonly subject?: string;
    readonly predicate?: string;
    readonly exclusive: boolean;
    readonly sourceLabel: string;
    readonly observedAt?: string;
    readonly excerptStart?: number;
    readonly excerptEnd?: number;
}

const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const IMPORT_VALUE_MAX_CHARS = 20_000;
const FACTS_FILE = 'data/memory/facts.json';
const NOTES_DIR = 'data/memory/notes';

/** Legacy fact keys with one meaningful current value per owner. */
const KNOWN_PREDICATES: Record<string, readonly string[]> = {
    name: ['name', 'owner_name', 'user_name', 'full_name', 'preferred_name'],
    timezone: ['timezone', 'time_zone', 'tz', 'user_timezone', 'owner_timezone'],
    location: ['location', 'city', 'home_city', 'user_location', 'owner_location'],
    language: ['language', 'preferred_language'],
    currency: ['currency', 'preferred_currency', 'default_currency']
};

const LegacyFact = z.object({
    key: z.string().min(1),
    value: z.string(),
    updatedAt: z.string().optional()
});

type SourceRead =
    { kind: 'absent' } | { kind: 'invalid'; reason: string } | { kind: 'ok'; text: string };

function sha256(text: string | Buffer): string {
    return createHash('sha256').update(text).digest('hex');
}

function errorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    const code = Reflect.get(error, 'code');
    return typeof code === 'string' ? code : undefined;
}

/** Reads a regular file under home without following symlinks. */
function readSource(home: string, relative: string, fingerprints: Map<string, string>): SourceRead {
    const absolute = path.join(home, relative);
    let stat: fs.Stats;
    try {
        stat = fs.lstatSync(absolute);
    } catch (error) {
        if (errorCode(error) === 'ENOENT') return { kind: 'absent' };
        throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile())
        return { kind: 'invalid', reason: 'not a regular file' };
    if (stat.size > MAX_SOURCE_BYTES) return { kind: 'invalid', reason: 'file too large' };
    const bytes = fs.readFileSync(absolute);
    fingerprints.set(relative, sha256(bytes));
    return { kind: 'ok', text: bytes.toString('utf8') };
}

function normalizeKey(key: string): string {
    return key
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '_')
        .replace(/^_+|_+$/g, '');
}

function canonicalPredicate(key: string): string | null {
    const normalized = normalizeKey(key);
    for (const [predicate, aliases] of Object.entries(KNOWN_PREDICATES))
        if (aliases.includes(normalized)) return predicate;
    return null;
}

function checkValue(value: string): { value: string | null; invalidReason?: string } {
    const trimmed = value.trim();
    if (trimmed.length === 0) return { value: null, invalidReason: 'empty value' };
    if (trimmed.length > IMPORT_VALUE_MAX_CHARS)
        return { value: null, invalidReason: 'value exceeds import limit' };
    return { value: trimmed };
}

function invalidFileUnit(source: LegacySource, relative: string, reason: string): LegacyUnit {
    return {
        source,
        locator: relative,
        content: `invalid:${reason}`,
        kind: 'fact',
        value: null,
        invalidReason: reason,
        exclusive: false,
        sourceLabel: `import:${path.basename(relative)}`
    };
}

/** Stable content-addressed locator; `occurrence` separates identical entries in one file. */
function contentLocator(relative: string, text: string, seen: Map<string, number>): string {
    const hash = sha256(text).slice(0, 16);
    const occurrence = (seen.get(hash) ?? 0) + 1;
    seen.set(hash, occurrence);
    return `${relative}#${hash}-${occurrence}`;
}

function readFacts(home: string, fingerprints: Map<string, string>): LegacyUnit[] | null {
    const read = readSource(home, FACTS_FILE, fingerprints);
    if (read.kind === 'absent') return null;
    if (read.kind === 'invalid') return [invalidFileUnit('facts', FACTS_FILE, read.reason)];
    let facts: Record<string, unknown>;
    try {
        const parsed: unknown = JSON.parse(read.text);
        const record = z.object({ facts: z.record(z.string(), z.unknown()) }).parse(parsed);
        facts = record.facts;
    } catch {
        return [invalidFileUnit('facts', FACTS_FILE, 'unreadable facts file')];
    }
    return Object.keys(facts)
        .sort()
        .map((recordKey): LegacyUnit => {
            const locator = `${FACTS_FILE}#key=${encodeURIComponent(recordKey)}`;
            const fact = LegacyFact.safeParse(facts[recordKey]);
            const content = JSON.stringify([recordKey, facts[recordKey] ?? null]);
            const base = {
                source: 'facts' as const,
                locator,
                content,
                sourceLabel: 'import:facts.json'
            };
            if (!fact.success)
                return {
                    ...base,
                    kind: 'fact',
                    value: null,
                    invalidReason: 'malformed fact',
                    exclusive: false
                };
            const predicate = canonicalPredicate(fact.data.key);
            const checked = checkValue(fact.data.value);
            const observed = z.string().datetime({ offset: true }).safeParse(fact.data.updatedAt);
            const normalizedKey = normalizeKey(fact.data.key);
            return {
                ...base,
                kind: predicate === null && normalizedKey.includes('pref') ? 'preference' : 'fact',
                value:
                    checked.value === null
                        ? null
                        : `${predicate ?? fact.data.key}: ${checked.value}`,
                invalidReason: checked.invalidReason,
                subject: 'owner',
                predicate: predicate ?? (normalizedKey || fact.data.key),
                exclusive: predicate !== null,
                observedAt: observed.success ? new Date(observed.data).toISOString() : undefined
            };
        });
}

function readWorkspaceEntries(
    home: string,
    source: 'workspace-user' | 'workspace-memory',
    fingerprints: Map<string, string>
): LegacyUnit[] | null {
    const relative = source === 'workspace-user' ? 'workspace/USER.md' : 'workspace/MEMORY.md';
    const read = readSource(home, relative, fingerprints);
    if (read.kind === 'absent') return null;
    if (read.kind === 'invalid') return [invalidFileUnit(source, relative, read.reason)];
    const units: LegacyUnit[] = [];
    const seen = new Map<string, number>();
    let offset = 0;
    for (const segment of read.text.split('§')) {
        const leading = segment.length - segment.trimStart().length;
        const text = segment.trim();
        const start = offset + leading;
        offset += segment.length + 1;
        if (text.length === 0) continue;
        const checked = checkValue(text);
        units.push({
            source,
            locator: contentLocator(relative, text, seen),
            content: text,
            kind: 'fact',
            value: checked.value,
            invalidReason: checked.invalidReason,
            exclusive: false,
            sourceLabel: `import:${path.basename(relative)}`,
            excerptStart: start,
            excerptEnd: start + text.length
        });
    }
    return units;
}

const NOTE_ENTRY = /^- \[(\d{2}):(\d{2})\] ?(.*)$/;

function readNotes(home: string, fingerprints: Map<string, string>): LegacyUnit[] | null {
    const directory = path.join(home, NOTES_DIR);
    let names: string[];
    try {
        const stat = fs.lstatSync(directory);
        if (stat.isSymbolicLink() || !stat.isDirectory())
            return [invalidFileUnit('notes', NOTES_DIR, 'not a regular directory')];
        names = fs.readdirSync(directory).filter((name) => name.endsWith('.md'));
    } catch (error) {
        if (errorCode(error) === 'ENOENT') return null;
        throw error;
    }
    const units: LegacyUnit[] = [];
    for (const name of names.sort()) {
        const relative = `${NOTES_DIR}/${name}`;
        const read = readSource(home, relative, fingerprints);
        if (read.kind === 'absent') continue;
        if (read.kind === 'invalid') {
            units.push(invalidFileUnit('notes', relative, read.reason));
            continue;
        }
        const date = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(name)?.[1];
        const seen = new Map<string, number>();
        const entries: { start: number; end: number; time?: string; lines: string[] }[] = [];
        let offset = 0;
        for (const line of read.text.split('\n')) {
            const lineStart = offset;
            offset += line.length + 1;
            const match = NOTE_ENTRY.exec(line);
            const current = entries[entries.length - 1];
            if (match) {
                entries.push({
                    start: lineStart,
                    end: lineStart + line.length,
                    time: `${match[1]}:${match[2]}`,
                    lines: [match[3]]
                });
            } else if (line.trim().length === 0) {
                continue;
            } else if (current && /^\s/.test(line)) {
                current.lines.push(line.trim());
                current.end = lineStart + line.length;
            } else {
                entries.push({
                    start: lineStart,
                    end: lineStart + line.length,
                    lines: [line.trim()]
                });
            }
        }
        for (const entry of entries) {
            const raw = read.text.slice(entry.start, entry.end);
            const text = entry.lines.join('\n').trim();
            const checked = checkValue(text);
            const stamp = [date, entry.time].filter(Boolean).join(' ');
            units.push({
                source: 'notes',
                locator: contentLocator(relative, raw, seen),
                content: raw,
                kind: 'episode',
                value:
                    checked.value === null
                        ? null
                        : stamp
                          ? `${stamp}: ${checked.value}`
                          : checked.value,
                invalidReason: checked.invalidReason,
                exclusive: false,
                sourceLabel: 'import:notes',
                // Local wall-clock time; the original time zone is unknown and stays unrecorded.
                observedAt: date ? (entry.time ? `${date}T${entry.time}` : date) : undefined,
                excerptStart: entry.start,
                excerptEnd: entry.end
            });
        }
    }
    return units;
}

function countFiles(
    home: string,
    relative: string,
    suffix: string
): { present: boolean; files: number } {
    try {
        const names = fs.readdirSync(path.join(home, relative));
        return { present: true, files: names.filter((name) => name.endsWith(suffix)).length };
    } catch {
        return { present: false, files: 0 };
    }
}

function fileExists(home: string, relative: string): { present: boolean; files: number } {
    const present = fs.existsSync(path.join(home, relative));
    return { present, files: present ? 1 : 0 };
}

function deferredSources(home: string): LegacyDeferredSource[] {
    return [
        {
            source: 'identity',
            ...fileExists(home, 'workspace/SOUL.md'),
            reason: 'Owner-authored identity stays in SOUL.md and is never auto-edited'
        },
        {
            source: 'heartbeat',
            ...fileExists(home, 'workspace/HEARTBEAT.md'),
            reason: 'Directives migrate with the attention engine, not memory'
        },
        {
            source: 'chats',
            ...countFiles(home, 'chats', '.json'),
            reason: 'Conversation history migration is opt-in and separate from memory'
        },
        {
            source: 'knowledge-index',
            ...fileExists(home, 'data/knowledge.db'),
            reason: 'Derived search index; rebuilt from canonical sources, not imported'
        }
    ];
}

/** Reads every legacy memory source without modifying it. */
function readLegacyUnits(home: string): {
    units: LegacyUnit[];
    present: Set<LegacySource>;
    fingerprints: Map<string, string>;
} {
    const fingerprints = new Map<string, string>();
    const present = new Set<LegacySource>();
    const units: LegacyUnit[] = [];
    const reads: [LegacySource, LegacyUnit[] | null][] = [
        ['facts', readFacts(home, fingerprints)],
        ['workspace-user', readWorkspaceEntries(home, 'workspace-user', fingerprints)],
        ['workspace-memory', readWorkspaceEntries(home, 'workspace-memory', fingerprints)],
        ['notes', readNotes(home, fingerprints)]
    ];
    for (const [source, sourceUnits] of reads) {
        if (sourceUnits === null) continue;
        present.add(source);
        units.push(...sourceUnits);
    }
    return { units, present, fingerprints };
}

/** Whether a home has earlier memories that an import would have to judge. */
export function hasLegacyMemory(home: string): boolean {
    return readLegacyUnits(home).units.length > 0;
}

type Disposition = 'imported' | 'merged' | 'quarantined' | 'excluded' | 'invalid' | 'unchanged';

function applyUnits(context: LedgerImportContext, units: readonly LegacyUnit[]): Disposition[] {
    const version = LEGACY_IMPORTER_VERSION;
    const scope = PERSONAL_SCOPE;
    const prepared = units.map((unit) => ({
        unit,
        locatorDigest: context.digest('locator', unit.locator),
        contentDigest: context.digest('content', unit.content),
        valueDigest: unit.value === null ? null : context.digest('value', unit.value)
    }));
    const pending = new Set(
        prepared.filter(
            (item) =>
                !context.hasMigrationItem(
                    version,
                    item.unit.source,
                    item.locatorDigest,
                    item.contentDigest
                )
        )
    );

    // Exclusive predicates with more than one distinct incoming value are all held for review.
    const exclusiveValues = new Map<string, Set<string>>();
    for (const item of pending) {
        if (!item.unit.exclusive || item.valueDigest === null) continue;
        if (
            context.isSuppressed(scope, 'locator', item.locatorDigest) ||
            context.isSuppressed(scope, 'value', item.valueDigest)
        )
            continue;
        const key = `${item.unit.subject}\0${item.unit.predicate}`;
        const values = exclusiveValues.get(key) ?? new Set<string>();
        values.add(item.valueDigest);
        exclusiveValues.set(key, values);
    }

    return prepared.map((item): Disposition => {
        const { unit, locatorDigest, contentDigest, valueDigest } = item;
        if (!pending.has(item)) return 'unchanged';
        const record = (
            disposition: Exclude<Disposition, 'unchanged'>,
            destination: string | null,
            reason: string
        ): Disposition => {
            context.recordItem({
                version,
                source: unit.source,
                locatorDigest,
                contentDigest,
                disposition,
                destination,
                reason
            });
            return disposition;
        };
        if (unit.value === null || valueDigest === null)
            return record('invalid', null, unit.invalidReason ?? 'invalid');
        if (
            context.isSuppressed(scope, 'locator', locatorDigest) ||
            context.isSuppressed(scope, 'value', valueDigest)
        )
            return record('excluded', null, 'suppressed by owner');

        const evidence: ImportEvidence = {
            locator: unit.locator,
            locatorDigest,
            contentDigest,
            excerptStart: unit.excerptStart,
            excerptEnd: unit.excerptEnd,
            observedAt: unit.observedAt
        };
        const input: ImportMemoryInput = {
            scope,
            kind: unit.kind,
            value: unit.value,
            subject: unit.subject,
            predicate: unit.predicate,
            exclusive: unit.exclusive,
            sourceLabel: unit.sourceLabel
        };
        const quarantine = (memory: { id: string; revision: number } | null, reason: string) =>
            record(
                'quarantined',
                context.createCandidate(
                    {
                        ...input,
                        memoryId: memory?.id,
                        baseRevision: memory?.revision,
                        reason
                    },
                    evidence
                ),
                reason
            );

        const prior = context.priorImportDestination(version, unit.source, locatorDigest);
        if (prior !== null) {
            const state = context.memoryState(prior);
            if (state.valueDigest === valueDigest) {
                context.linkEvidence(prior, evidence);
                return record('merged', prior, 'source revision matches current memory');
            }
            return quarantine(
                { id: prior, revision: state.revision },
                'Source changed since it was imported'
            );
        }
        if (unit.exclusive && unit.subject && unit.predicate) {
            const existing = context.activeExclusive(scope, unit.subject, unit.predicate);
            if (existing) {
                if (existing.valueDigest === valueDigest) {
                    context.linkEvidence(existing.id, evidence);
                    return record('merged', existing.id, 'same value as current memory');
                }
                return quarantine(existing, 'Conflicts with the current remembered value');
            }
            const distinct = exclusiveValues.get(`${unit.subject}\0${unit.predicate}`);
            if (distinct && distinct.size > 1)
                return quarantine(null, 'Legacy sources disagree on this value');
        } else {
            const duplicate = context.activeByValue(scope, valueDigest);
            if (duplicate) {
                context.linkEvidence(duplicate.id, evidence);
                return record('merged', duplicate.id, 'duplicate of existing memory');
            }
        }
        return record('imported', context.createMemory(input, evidence), 'imported');
    });
}

function emptyCounts(): { -readonly [K in keyof LegacyDispositionCounts]: number } {
    return {
        units: 0,
        imported: 0,
        merged: 0,
        quarantined: 0,
        excluded: 0,
        invalid: 0,
        unchanged: 0
    };
}

function isBalanced(counts: LegacyDispositionCounts): boolean {
    return (
        counts.units ===
        counts.imported +
            counts.merged +
            counts.quarantined +
            counts.excluded +
            counts.invalid +
            counts.unchanged
    );
}

/**
 * Imports legacy facts, workspace entries and notes into `ledger`. With `dryRun` the whole
 * import runs inside a rolled-back transaction, so the report is exactly what a real run would do
 * and nothing is written.
 */
export function importLegacyMemory(
    ledger: MemoryLedger,
    home: string,
    options: { dryRun: boolean }
): LegacyImportReport {
    const { units, present, fingerprints } = readLegacyUnits(home);
    const deferred = deferredSources(home);
    const build = (dispositions: readonly Disposition[], batchId: string | null) => {
        const perSource = new Map(LEGACY_SOURCES.map((source) => [source, emptyCounts()]));
        const totals = emptyCounts();
        units.forEach((unit, index) => {
            const disposition = dispositions[index];
            for (const counts of [perSource.get(unit.source), totals]) {
                if (!counts) continue;
                counts.units += 1;
                counts[disposition] += 1;
            }
        });
        const sources = LEGACY_SOURCES.map((source) => ({
            source,
            present: present.has(source),
            ...(perSource.get(source) ?? emptyCounts())
        }));
        return {
            importerVersion: LEGACY_IMPORTER_VERSION,
            dryRun: options.dryRun,
            batchId,
            sources,
            totals,
            balanced:
                dispositions.length === units.length &&
                sources.every(isBalanced) &&
                isBalanced(totals),
            deferred
        };
    };
    const { result, batchId } = ledger.runImportBatch(
        LEGACY_IMPORTER_VERSION,
        options.dryRun,
        (context) => applyUnits(context, units),
        (dispositions) => build(dispositions, null)
    );
    const originalsUnchanged = [...fingerprints].every(([relative, digest]) => {
        try {
            return sha256(fs.readFileSync(path.join(home, relative))) === digest;
        } catch {
            return false;
        }
    });
    return { ...build(result, batchId), originalsUnchanged };
}

/**
 * Dry-run report for a home. Uses the existing ledger when there is one (so earlier imports and
 * suppressions count) and an in-memory ledger otherwise, so a preview never creates files.
 */
export function previewLegacyImport(home: string): LegacyImportReport {
    if (fs.existsSync(memoryLedgerPath(home)))
        return importLegacyMemory(openMemoryLedger(home), home, { dryRun: true });
    const scratch = new MemoryLedger(':memory:');
    try {
        return importLegacyMemory(scratch, home, { dryRun: true });
    } finally {
        scratch.close();
    }
}

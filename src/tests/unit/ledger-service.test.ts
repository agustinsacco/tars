import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import {
    LedgerError,
    MemoryLedger,
    buildRecallQuery,
    type MemoryActor,
    type MemoryChange
} from '../../memory/ledger.js';

const OWNER: MemoryActor = { principal: 'owner', label: 'test' };
const directories: string[] = [];
const ledgers: MemoryLedger[] = [];

function createLedger(now?: () => Date): { ledger: MemoryLedger; filename: string; home: string } {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-ledger-'));
    directories.push(home);
    const filename = path.join(home, 'data', 'memory-ledger.db');
    const ledger = new MemoryLedger(filename, { now, home });
    ledgers.push(ledger);
    return { ledger, filename, home };
}

function reopen(filename: string): MemoryLedger {
    const ledger = new MemoryLedger(filename);
    ledgers.push(ledger);
    return ledger;
}

function codeOf(fn: () => unknown): string | undefined {
    try {
        fn();
    } catch (error) {
        return error instanceof LedgerError ? error.code : 'other';
    }
    return undefined;
}

afterEach(() => {
    for (const ledger of ledgers.splice(0)) {
        try {
            ledger.close();
        } catch {
            // already closed by the test
        }
    }
    for (const directory of directories.splice(0))
        fs.rmSync(directory, { recursive: true, force: true });
});

describe('MemoryLedger.undo', () => {
    it('forgets a new memory and restores the earlier words of a correction', () => {
        const { ledger } = createLedger();
        const first = ledger.remember(OWNER, { kind: 'fact', value: 'Works at Acme' }).memory;
        const next = ledger.correct(OWNER, first.id, {
            value: 'Works at Globex',
            expectedRevision: first.revision
        });
        expect(ledger.savedNote(first.id, next.revision)).toEqual({
            id: first.id,
            revision: 2,
            text: 'Works at Globex',
            state: 'saved',
            was: 'Works at Acme'
        });
        // The first save was replaced, so its Undo must not drop the newer words.
        expect(ledger.savedNote(first.id, 1).state).toBe('changed');
        expect(codeOf(() => ledger.undo(OWNER, first.id, 1))).toBe('conflict');
        ledger.undo(OWNER, first.id, 2);
        expect(ledger.get(first.id).value).toBe('Works at Acme');
        expect(ledger.savedNote(first.id, 2).state).toBe('undone');
        expect(codeOf(() => ledger.undo(OWNER, first.id, 2))).toBe('conflict');

        const other = ledger.remember(OWNER, { kind: 'fact', value: 'Has a red bike' }).memory;
        ledger.undo(OWNER, other.id, other.revision);
        expect(ledger.list().map(({ value }) => value)).toEqual(['Works at Acme']);
        // Nothing keeps the words after that.
        expect(ledger.savedNote(other.id, 1)).toMatchObject({ text: '', state: 'undone' });
        expect(codeOf(() => ledger.undo(OWNER, other.id, 1))).toBe('not_found');
    });

    it('names who made a change', () => {
        const { ledger } = createLedger();
        const changes: MemoryChange[] = [];
        ledger.onChange((change) => changes.push(change));
        const { candidate } = ledger.propose(
            { principal: 'owner', label: 'assistant' },
            {
                scope: 'personal',
                kind: 'fact',
                value: 'Has a red bike',
                reason: 'test',
                extractor: 'memory',
                evidence: [{ origin: 'conversation', locator: 'tool:memory:1' }]
            }
        );
        ledger.acceptCandidate({ principal: 'owner', label: 'conversation' }, candidate!.id);
        expect(changes.map(({ type, by }) => [type, by])).toEqual([
            ['candidate', undefined],
            ['remembered', 'owner:conversation']
        ]);
    });
});

describe('MemoryLedger.projection', () => {
    it('holds every confirmed fact, but no dated notes, and prefers standing rules', () => {
        const { ledger } = createLedger();
        for (const [kind, value] of [
            ['fact', 'Has a red bike'],
            ['episode', 'Called the plumber'],
            ['preference', 'Reports in CAD']
        ] as const)
            ledger.remember(OWNER, { kind, value });
        expect(ledger.projection({ principal: 'owner' }).items.map(({ value }) => value)).toEqual([
            'Reports in CAD',
            'Has a red bike'
        ]);
        expect(ledger.projection({ principal: 'owner', private: true }).items).toEqual([]);
    });

    it('stays bounded, and one long entry does not hide the rest', () => {
        const { ledger } = createLedger();
        ledger.remember(OWNER, { kind: 'preference', value: 'Short one' });
        for (let i = 0; i < 4; i++)
            ledger.remember(OWNER, { kind: 'preference', value: `${i} ${'long '.repeat(380)}` });
        ledger.remember(OWNER, { kind: 'fact', value: 'Another short one' });
        const { items } = ledger.projection({ principal: 'owner' });
        expect(items.reduce((sum, { value }) => sum + value.length, 0)).toBeLessThanOrEqual(6_000);
        const values = items.map(({ value }) => value);
        expect(values).toEqual(expect.arrayContaining(['Short one', 'Another short one']));
    });
});

describe('MemoryLedger.remember', () => {
    it('stores an owner memory with a receipt and is idempotent for the same value', () => {
        // ARRANGE
        const { ledger } = createLedger();

        // ACT
        const first = ledger.remember(OWNER, { kind: 'preference', value: 'Reports in CAD' });
        const repeat = ledger.remember(OWNER, { kind: 'preference', value: '  reports in cad ' });

        // ASSERT
        expect(first.created).toBe(true);
        expect(first.memory).toMatchObject({
            kind: 'preference',
            value: 'Reports in CAD',
            scope: 'personal',
            source: 'owner',
            revision: 1
        });
        expect(repeat.created).toBe(false);
        expect(repeat.memory.id).toBe(first.memory.id);
        expect(ledger.list()).toHaveLength(1);
    });

    it('refuses direct writes from non-owners and private sessions', () => {
        const { ledger } = createLedger();
        const input = { kind: 'fact' as const, value: 'x' };
        expect(codeOf(() => ledger.remember({ principal: 'worker' }, input))).toBe('forbidden');
        expect(codeOf(() => ledger.remember({ principal: 'owner', private: true }, input))).toBe(
            'forbidden'
        );
        expect(ledger.list()).toHaveLength(0);
    });

    it('lets an exclusive owner statement supersede the previous value', () => {
        const { ledger } = createLedger();
        const base = {
            kind: 'preference' as const,
            subject: 'owner',
            predicate: 'report-currency',
            exclusive: true
        };
        const cad = ledger.remember(OWNER, { ...base, value: 'Use CAD for reports' });

        const usd = ledger.remember(OWNER, { ...base, value: 'Use USD for all reports' });

        expect(usd.memory.id).toBe(cad.memory.id);
        expect(usd.memory.revision).toBe(2);
        expect(usd.superseded).toEqual({ id: cad.memory.id, revision: 1 });
        const recalled = ledger.recall({ principal: 'owner' }, 'report currency');
        expect(recalled.items.map((item) => item.value)).toEqual(['Use USD for all reports']);
        expect(ledger.versions(cad.memory.id).map((version) => version.value)).toEqual([
            'Use USD for all reports',
            'Use CAD for reports'
        ]);
    });
});

describe('MemoryLedger.correct', () => {
    it('applies a correction immediately and rejects a stale revision', () => {
        const { ledger } = createLedger();
        const { memory } = ledger.remember(OWNER, { kind: 'fact', value: 'Supplier is Acme' });

        const corrected = ledger.correct(OWNER, memory.id, {
            value: 'Supplier is Globex',
            expectedRevision: 1
        });

        expect(corrected.revision).toBe(2);
        expect(
            codeOf(() =>
                ledger.correct(OWNER, memory.id, { value: 'Initech', expectedRevision: 1 })
            )
        ).toBe('conflict');
        const packet = ledger.recall({ principal: 'owner' }, 'supplier');
        expect(packet.items.map((item) => item.value)).toEqual(['Supplier is Globex']);
        expect(ledger.versions(memory.id)).toEqual([
            { value: 'Supplier is Globex', revision: 2, source: 'owner' },
            { value: 'Supplier is Acme', revision: 1, source: 'owner' }
        ]);
    });
});

describe('MemoryLedger.recall scope isolation', () => {
    it('filters by scope before ranking and denies non-owners by default', () => {
        const { ledger } = createLedger();
        ledger.remember(OWNER, { kind: 'fact', value: 'Personal dentist is Dr Lee' });
        ledger.remember(OWNER, {
            kind: 'decision',
            value: 'Dentist portal launch uses the blue theme',
            scope: 'project:portal'
        });

        const personal = ledger.recall({ principal: 'owner' }, 'dentist');
        const project = ledger.recall({ principal: 'owner', project: 'project:portal' }, 'dentist');
        const relay = ledger.recall({ principal: 'relay' }, 'dentist');
        const granted = ledger.recall(
            { principal: 'worker', grantedScopes: ['project:portal'] },
            'dentist'
        );
        const privateSession = ledger.recall({ principal: 'owner', private: true }, 'dentist');

        expect(personal.items.map((item) => item.scope)).toEqual(['personal']);
        expect(project.items.map((item) => item.scope).sort()).toEqual([
            'personal',
            'project:portal'
        ]);
        expect(project.items[0].scope).toBe('project:portal');
        expect(relay).toMatchObject({ items: [], reason: 'no-scope' });
        expect(granted.items.map((item) => item.scope)).toEqual(['project:portal']);
        expect(privateSession).toMatchObject({ items: [], reason: 'private' });
    });

    it('honors a project opting out of personal context', () => {
        const { ledger } = createLedger();
        ledger.remember(OWNER, { kind: 'fact', value: 'Home wifi router is in the hallway' });
        ledger.setProjectIncludesPersonal(OWNER, 'project:client-x', false);

        const packet = ledger.recall({ principal: 'owner', project: 'project:client-x' }, 'router');

        expect(packet.scopes).toEqual(['project:client-x']);
        expect(packet.items).toEqual([]);
    });

    it('respects validity windows and the voice budget', () => {
        let clock = new Date('2026-12-01T12:00:00Z');
        const { ledger } = createLedger(() => clock);
        ledger.remember(OWNER, {
            kind: 'preference',
            value: 'Use USD for supplier Acme this week',
            validTo: '2026-12-08T00:00:00Z'
        });
        for (let index = 0; index < 5; index += 1)
            ledger.remember(OWNER, { kind: 'fact', value: `Supplier note number ${index}` });

        const voice = ledger.recall({ principal: 'owner' }, 'supplier', { budget: 'voice' });
        clock = new Date('2026-12-10T12:00:00Z');
        const later = ledger.recall({ principal: 'owner' }, 'supplier usd acme', {
            budget: 'deep'
        });

        expect(voice.items).toHaveLength(3);
        expect(voice.truncated).toBe(true);
        expect(later.items.some((item) => item.value.includes('USD'))).toBe(false);
    });

    it('builds a relaxed prefix query without mandatory AND', () => {
        expect(buildRecallQuery('What did I say about the Supplier?')).toBe('"supplier"*');
        expect(buildRecallQuery('dentist  portal')).toBe('"dentist"* OR "portal"*');
        expect(buildRecallQuery('   ')).toBeNull();
    });
});

describe('MemoryLedger.forget', () => {
    it('removes plaintext everywhere, survives restart and suppresses relearning', () => {
        // ARRANGE
        const { ledger, filename } = createLedger();
        const secret = 'Zanzibarquux allergy to penicillin';
        const { memory } = ledger.remember(OWNER, {
            kind: 'fact',
            value: secret,
            evidence: [{ origin: 'owner', locator: 'conversation:turn-1', excerpt: secret }]
        });
        ledger.correct(OWNER, memory.id, { value: `${secret} (confirmed)`, expectedRevision: 1 });
        const changes: MemoryChange[] = [];
        ledger.onChange((change) => changes.push(change));
        const keyBefore = ledger.projection({ principal: 'owner' }).key;
        const stored = ['', '-wal']
            .filter((suffix) => fs.existsSync(filename + suffix))
            .map((suffix) => fs.readFileSync(filename + suffix));
        expect(Buffer.concat(stored).includes('Zanzibarquux')).toBe(true);

        // ACT
        expect(codeOf(() => ledger.forget(OWNER, memory.id, 1))).toBe('conflict');
        const result = ledger.forget(OWNER, memory.id, 2);
        ledger.close();

        // ASSERT
        expect(result.scope).toBe('personal');
        expect(changes.map((change) => change.type)).toEqual(['forgotten']);
        for (const suffix of ['', '-wal']) {
            if (!fs.existsSync(filename + suffix)) continue;
            expect(fs.readFileSync(filename + suffix).includes('Zanzibarquux')).toBe(false);
        }
        const reopened = reopen(filename);
        expect(reopened.list()).toEqual([]);
        expect(reopened.recall({ principal: 'owner' }, 'zanzibarquux').items).toEqual([]);
        expect(codeOf(() => reopened.versions(memory.id))).toBe('not_found');
        expect(reopened.projection({ principal: 'owner' }).key).not.toBe(keyBefore);
        const relearn = reopened.propose(
            { principal: 'job' },
            {
                kind: 'fact',
                value: secret,
                reason: 'seen in chat',
                extractor: 'dream-v1',
                evidence: [{ origin: 'conversation', locator: 'conversation:turn-9' }]
            }
        );
        expect(relearn.status).toBe('suppressed');
        expect(reopened.countRows('memory_candidate')).toBe(0);
    });
});

describe('MemoryLedger learning candidates', () => {
    const proposal = {
        kind: 'preference' as const,
        value: 'Prefers morning meetings',
        reason: 'Said so twice',
        extractor: 'dream-v1',
        evidence: [{ origin: 'conversation' as const, locator: 'conversation:turn-3' }]
    };

    it('is replay-safe and only becomes memory on owner acceptance', () => {
        const { ledger } = createLedger();

        const first = ledger.propose({ principal: 'job' }, proposal);
        const replay = ledger.propose({ principal: 'job' }, proposal);

        expect(first.status).toBe('pending');
        expect(replay).toMatchObject({
            status: 'duplicate',
            candidate: { id: first.candidate?.id }
        });
        expect(ledger.list()).toEqual([]);
        expect(
            codeOf(() => ledger.acceptCandidate({ principal: 'job' }, first.candidate!.id))
        ).toBe('forbidden');
        const accepted = ledger.acceptCandidate(OWNER, first.candidate!.id);
        expect(accepted).toMatchObject({ value: 'Prefers morning meetings', source: 'learned' });
        const why = ledger.explain(accepted.id);
        expect(why.revisions[0].certainty).toBe('confirmed');
        expect(why.revisions[0].evidence[0]).toMatchObject({
            origin: 'conversation',
            locator: 'conversation:turn-3'
        });
    });

    it('cannot overwrite a concurrent owner correction', () => {
        const { ledger } = createLedger();
        const { memory } = ledger.remember(OWNER, {
            kind: 'preference',
            value: 'Tea in the morning'
        });
        const candidate = ledger.propose(
            { principal: 'job' },
            { ...proposal, value: 'Coffee in the morning', memoryId: memory.id, baseRevision: 1 }
        );
        ledger.correct(OWNER, memory.id, { value: 'Matcha in the morning', expectedRevision: 1 });

        expect(codeOf(() => ledger.acceptCandidate(OWNER, candidate.candidate!.id))).toBe(
            'conflict'
        );
        expect(ledger.get(memory.id).value).toBe('Matcha in the morning');
        expect(ledger.getCandidate(candidate.candidate!.id).status).toBe('stale');
        const late = ledger.propose(
            { principal: 'job' },
            { ...proposal, value: 'Espresso', memoryId: memory.id, baseRevision: 1 }
        );
        expect(late.status).toBe('stale');
    });

    it('declining clears the text and suppresses the same suggestion', () => {
        const { ledger } = createLedger();
        const first = ledger.propose({ principal: 'job' }, proposal);

        ledger.declineCandidate(OWNER, first.candidate!.id);

        expect(ledger.getCandidate(first.candidate!.id)).toMatchObject({
            status: 'declined',
            value: null
        });
        const again = ledger.propose(
            { principal: 'job' },
            { ...proposal, evidence: [{ origin: 'conversation', locator: 'conversation:turn-8' }] }
        );
        expect(again.status).toBe('suppressed');
        expect(codeOf(() => ledger.propose({ principal: 'owner', private: true }, proposal))).toBe(
            'forbidden'
        );
    });
});

describe('MemoryLedger projection and schema invariants', () => {
    it('projects pinned and confirmed preferences and changes key on correction', () => {
        const { ledger } = createLedger();
        const { memory } = ledger.remember(OWNER, { kind: 'preference', value: 'Short answers' });
        ledger.remember(OWNER, { kind: 'episode', value: 'Went hiking on Sunday' });
        const before = ledger.projection({ principal: 'owner' });

        ledger.correct(OWNER, memory.id, { value: 'Short spoken answers', expectedRevision: 1 });
        const after = ledger.projection({ principal: 'owner' });

        expect(before.items.map((item) => item.value)).toEqual(['Short answers']);
        expect(after.markdown).toContain('Short spoken answers');
        expect(after.key).not.toBe(before.key);
        expect(ledger.projection({ principal: 'guild' }).items).toEqual([]);
    });

    it('enforces one active exclusive value per subject and predicate in SQL', () => {
        const { ledger, filename } = createLedger();
        ledger.remember(OWNER, {
            kind: 'fact',
            value: 'timezone: America/Toronto',
            subject: 'owner',
            predicate: 'timezone',
            exclusive: true
        });
        ledger.close();
        const db = new DatabaseSync(filename);
        try {
            db.exec('PRAGMA foreign_keys=ON');
            expect(() =>
                db.exec(`BEGIN;
                    INSERT INTO memory(id, scope_id, kind, subject, predicate, exclusive, status,
                        value_digest, current_revision, created_at, updated_at)
                    VALUES ('mem_x', 'personal', 'fact', 'owner', 'timezone', 1, 'active', 'd', 1, 'now', 'now');
                    INSERT INTO memory_revision(memory_id, revision, value, certainty, source_kind,
                        source_label, created_by, recorded_at)
                    VALUES ('mem_x', 1, 'v', 'confirmed', 'owner', 'owner', 'owner', 'now');
                    COMMIT;`)
            ).toThrow(/UNIQUE/);
            db.exec('ROLLBACK');
        } finally {
            db.close();
        }
    });
});

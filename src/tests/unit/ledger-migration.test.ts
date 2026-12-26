import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    closeMemoryLedgers,
    importLegacyMemory,
    memoryLedgerPath,
    openMemoryLedger,
    previewLegacyImport,
    type LegacyImportReport,
    type MemoryActor
} from '../../memory/ledger.js';

const OWNER: MemoryActor = { principal: 'owner', label: 'test' };
const directories: string[] = [];

function write(home: string, relative: string, content: string): void {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
}

function facts(entries: Record<string, unknown>): string {
    return JSON.stringify({ facts: entries }, null, 2);
}

/** Synthetic legacy home; no personal data. */
function createLegacyHome(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-ledger-migration-'));
    directories.push(home);
    write(
        home,
        'data/memory/facts.json',
        facts({
            name: { key: 'name', value: 'Sam Example', updatedAt: '2026-01-02T03:04:05.000Z' },
            user_name: {
                key: 'user_name',
                value: 'Sam Example',
                updatedAt: '2026-02-01T00:00:00.000Z'
            },
            timezone: {
                key: 'timezone',
                value: 'America/Toronto',
                updatedAt: '2026-01-01T00:00:00.000Z'
            },
            tz: { key: 'tz', value: 'Europe/Madrid', updatedAt: '2026-03-01T00:00:00.000Z' },
            favorite_tool: {
                key: 'favorite_tool',
                value: 'Vim',
                updatedAt: '2026-01-01T00:00:00.000Z'
            },
            broken: { key: 'broken' }
        })
    );
    write(
        home,
        'workspace/USER.md',
        'Owner likes concise replies\n§\nOwner cycles to work\n§\nOwner likes concise replies'
    );
    write(home, 'workspace/MEMORY.md', 'Backups run nightly on the NAS');
    write(home, 'workspace/SOUL.md', '# SOUL');
    write(
        home,
        'data/memory/notes/2026-11-30.md',
        '- [09:15] Called the plumber\n  about the leak\n- [17:00] Ordered paint\n'
    );
    write(home, 'data/memory/notes/2026-12-01.md', '- [08:00] Dentist booked for Friday\n');
    write(home, 'chats/session-1.json', '[]');
    return home;
}

function snapshot(home: string): Map<string, string> {
    const files = new Map<string, string>();
    const walk = (directory: string) => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (!entry.name.startsWith('memory-ledger.db'))
                files.set(path.relative(home, full), fs.readFileSync(full, 'base64'));
        }
    };
    walk(home);
    return files;
}

function source(report: LegacyImportReport, name: string) {
    return report.sources.find((entry) => entry.source === name);
}

afterEach(() => {
    closeMemoryLedgers();
    for (const directory of directories.splice(0))
        fs.rmSync(directory, { recursive: true, force: true });
});

describe('previewLegacyImport', () => {
    it('reports balanced aggregate counts without writing anything', () => {
        // ARRANGE
        const home = createLegacyHome();
        const before = snapshot(home);

        // ACT
        const report = previewLegacyImport(home);

        // ASSERT
        expect(fs.existsSync(memoryLedgerPath(home))).toBe(false);
        expect(snapshot(home)).toEqual(before);
        expect(report).toMatchObject({
            dryRun: true,
            batchId: null,
            balanced: true,
            originalsUnchanged: true
        });
        expect(source(report, 'facts')).toMatchObject({
            present: true,
            units: 6,
            imported: 2,
            merged: 1,
            quarantined: 2,
            invalid: 1
        });
        expect(source(report, 'workspace-user')).toMatchObject({
            units: 3,
            imported: 2,
            merged: 1
        });
        expect(source(report, 'workspace-memory')).toMatchObject({ units: 1, imported: 1 });
        expect(source(report, 'notes')).toMatchObject({ units: 3, imported: 3 });
        expect(report.totals.units).toBe(13);
        expect(report.deferred.find((entry) => entry.source === 'chats')).toMatchObject({
            present: true,
            files: 1
        });
        expect(JSON.stringify(report)).not.toMatch(/Sam Example|plumber|Vim/);
    });
});

describe('importLegacyMemory', () => {
    it('matches the dry run, preserves originals and is idempotent on rerun', () => {
        const home = createLegacyHome();
        const before = snapshot(home);
        const preview = previewLegacyImport(home);
        const ledger = openMemoryLedger(home);

        const first = importLegacyMemory(ledger, home, { dryRun: false });
        const rowsAfterFirst = ledger.countRows('memory');
        const second = importLegacyMemory(ledger, home, { dryRun: false });

        expect({ ...first, dryRun: true, batchId: null }).toEqual(preview);
        expect(first.batchId).toMatch(/^batch_/);
        expect(snapshot(home)).toEqual(before);
        expect(second.totals).toMatchObject({ units: 13, unchanged: 13, imported: 0, merged: 0 });
        expect(second.balanced).toBe(true);
        expect(ledger.countRows('memory')).toBe(rowsAfterFirst);
        expect(ledger.countRows('memory_candidate')).toBe(2);
    });

    it('imports as unconfirmed with provenance and keeps conflicts for review', () => {
        const home = createLegacyHome();
        const ledger = openMemoryLedger(home);

        importLegacyMemory(ledger, home, { dryRun: false });

        const memories = ledger.list();
        const name = memories.find((memory) => memory.value === 'name: Sam Example');
        expect(name?.source).toBe('import:facts.json');
        const why = ledger.explain(name!.id);
        expect(why.revisions[0].certainty).toBe('imported');
        expect(why.revisions[0].evidence.map((item) => item.locator).sort()).toEqual([
            'data/memory/facts.json#key=name',
            'data/memory/facts.json#key=user_name'
        ]);
        expect(why.revisions[0].evidence.every((item) => item.available)).toBe(true);
        const note = memories.find((memory) => memory.value.includes('plumber'));
        expect(note).toMatchObject({
            kind: 'episode',
            value: '2026-11-30 09:15: Called the plumber\nabout the leak'
        });
        expect(ledger.explain(note!.id).revisions[0].evidence[0]).toMatchObject({
            observedAt: '2026-11-30T09:15',
            sourceZone: null
        });
        expect(memories.some((memory) => memory.value.startsWith('timezone'))).toBe(false);
        expect(
            ledger
                .listCandidates()
                .map((candidate) => candidate.value)
                .sort()
        ).toEqual(['timezone: America/Toronto', 'timezone: Europe/Madrid']);
        // Only the curated profile files reach every conversation. Facts and notes are recalled.
        const known = ledger.projection({ principal: 'owner' }).items;
        expect(known.length).toBeGreaterThan(0);
        expect(new Set(known.map(({ source }) => source))).toEqual(
            new Set(['import:USER.md', 'import:MEMORY.md'])
        );
    });

    it('quarantines a changed source instead of overwriting an owner correction', () => {
        const home = createLegacyHome();
        const ledger = openMemoryLedger(home);
        importLegacyMemory(ledger, home, { dryRun: false });
        const tool = ledger.list().find((memory) => memory.value === 'favorite_tool: Vim')!;
        ledger.correct(OWNER, tool.id, { value: 'favorite_tool: Helix', expectedRevision: 1 });
        const raw = JSON.parse(fs.readFileSync(path.join(home, 'data/memory/facts.json'), 'utf8'));
        raw.facts.favorite_tool = {
            key: 'favorite_tool',
            value: 'Emacs',
            updatedAt: '2026-06-01T00:00:00.000Z'
        };
        write(home, 'data/memory/facts.json', JSON.stringify(raw));

        const report = importLegacyMemory(ledger, home, { dryRun: false });

        expect(source(report, 'facts')).toMatchObject({ quarantined: 1, unchanged: 5 });
        expect(ledger.get(tool.id)).toMatchObject({ value: 'favorite_tool: Helix', revision: 2 });
        const candidate = ledger.listCandidates().find((item) => item.memoryId === tool.id);
        expect(candidate).toMatchObject({
            value: 'favorite_tool: Emacs',
            currentValue: 'favorite_tool: Helix',
            baseRevision: 2
        });
    });

    it('never resurrects a forgotten import', () => {
        const home = createLegacyHome();
        const ledger = openMemoryLedger(home);
        importLegacyMemory(ledger, home, { dryRun: false });
        const tool = ledger.list().find((memory) => memory.value === 'favorite_tool: Vim')!;
        ledger.forget(OWNER, tool.id, 1);
        const raw = JSON.parse(fs.readFileSync(path.join(home, 'data/memory/facts.json'), 'utf8'));
        raw.facts.favorite_tool.updatedAt = '2026-07-01T00:00:00.000Z';
        write(home, 'data/memory/facts.json', JSON.stringify(raw));
        write(home, 'workspace/MEMORY.md', 'Backups run nightly on the NAS\n§\nfavorite_tool: Vim');

        const preview = previewLegacyImport(home);
        const report = importLegacyMemory(ledger, home, { dryRun: false });

        expect(preview.totals.excluded).toBe(2);
        expect(report.totals.excluded).toBe(2);
        expect(ledger.list().some((memory) => memory.value.includes('Vim'))).toBe(false);
        expect(ledger.recall({ principal: 'owner' }, 'favorite tool vim').items).toEqual([]);
    });

    it('does not follow symlinked sources', () => {
        const home = createLegacyHome();
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-ledger-outside-'));
        directories.push(outside);
        write(
            outside,
            'facts.json',
            facts({
                leaked: { key: 'leaked', value: 'outside', updatedAt: '2026-01-01T00:00:00.000Z' }
            })
        );
        fs.rmSync(path.join(home, 'data/memory/facts.json'));
        fs.symlinkSync(path.join(outside, 'facts.json'), path.join(home, 'data/memory/facts.json'));

        const report = previewLegacyImport(home);

        expect(source(report, 'facts')).toMatchObject({ units: 1, invalid: 1, imported: 0 });
        expect(report.balanced).toBe(true);
    });
});

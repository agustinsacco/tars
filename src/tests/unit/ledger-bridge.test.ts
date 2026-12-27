import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { configure } from '../../companion/preferences.js';
import {
    MemoryBridge,
    cutoverLegacyMemory,
    ledgerCutoverPath,
    legacyMemoryWaits,
    legacyMemoryWriteFence,
    resolveMemoryMode,
    startLedgerWhenEmpty
} from '../../memory/ledger-bridge.js';
import {
    closeMemoryLedgers,
    memoryLedgerPath,
    openMemoryLedger,
    type MemoryActor,
    type MemoryChange
} from '../../memory/ledger.js';
import { WorkspaceStore } from '../../memory/workspace-store.js';
import { MemoryTool } from '../../harness/tools/memory-tool.js';

const OWNER: MemoryActor = { principal: 'owner', label: 'test' };
const directories: string[] = [];

function write(home: string, relative: string, content: string): void {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
}

function readAll(home: string, relatives: readonly string[]): string[] {
    return relatives.map((relative) => fs.readFileSync(path.join(home, relative), 'utf8'));
}

const LEGACY_FILES = ['data/memory/facts.json', 'workspace/USER.md', 'workspace/MEMORY.md'];

/** Synthetic legacy home; no personal data. */
async function createLegacyHome(options: { companion?: boolean } = {}): Promise<string> {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-ledger-bridge-'));
    directories.push(home);
    await new WorkspaceStore(home).ensure();
    write(
        home,
        'data/memory/facts.json',
        JSON.stringify({
            facts: {
                favorite_tool: {
                    key: 'favorite_tool',
                    value: 'Vim',
                    updatedAt: '2026-01-01T00:00:00.000Z'
                }
            }
        })
    );
    write(home, 'workspace/USER.md', 'Owner prefers metric units\n§\nOwner works on Zephyrcraft');
    write(home, 'workspace/MEMORY.md', 'Nightly backup runs at 02:00');
    if (options.companion ?? true)
        configure(home, { origin: 'https://tars.example.ts.net', port: 8443, enabled: true });
    return home;
}

afterEach(() => {
    closeMemoryLedgers();
    for (const directory of directories.splice(0))
        fs.rmSync(directory, { recursive: true, force: true });
});

describe('resolveMemoryMode', () => {
    it('stays legacy until a cutover marker exists', async () => {
        const home = await createLegacyHome();

        expect(resolveMemoryMode(home)).toEqual({ kind: 'legacy' });
        expect(legacyMemoryWriteFence(home)).toBeNull();
    });

    it('fails closed for an invalid marker or a missing ledger', async () => {
        const home = await createLegacyHome();
        write(home, 'data/memory-ledger-cutover.json', '{"version":1}');
        expect(resolveMemoryMode(home)).toMatchObject({ kind: 'blocked' });

        fs.rmSync(ledgerCutoverPath(home));
        cutoverLegacyMemory(home, { dryRun: false });
        closeMemoryLedgers();
        fs.rmSync(memoryLedgerPath(home));
        expect(resolveMemoryMode(home)).toEqual({
            kind: 'blocked',
            reason: expect.stringContaining('missing') as unknown as string
        });
        expect(() => cutoverLegacyMemory(home)).toThrow(/missing/);
    });
});

describe('cutoverLegacyMemory', () => {
    it('previews by default without creating a ledger or a marker', async () => {
        const home = await createLegacyHome();

        const report = cutoverLegacyMemory(home);

        expect(report).toMatchObject({ status: 'preview', dryRun: true, balanced: true });
        expect(report.totals?.units).toBe(4);
        expect(fs.existsSync(memoryLedgerPath(home))).toBe(false);
        expect(fs.existsSync(ledgerCutoverPath(home))).toBe(false);
        expect(resolveMemoryMode(home).kind).toBe('legacy');
    });

    it('requires the companion to be enabled', async () => {
        const home = await createLegacyHome({ companion: false });

        expect(() => cutoverLegacyMemory(home, { dryRun: false })).toThrow(/companion/);
        expect(fs.existsSync(ledgerCutoverPath(home))).toBe(false);
    });

    it('imports, preserves originals and writes a sticky owner-only marker', async () => {
        const home = await createLegacyHome();
        const originals = readAll(home, LEGACY_FILES);

        const report = cutoverLegacyMemory(home, {
            dryRun: false,
            now: () => new Date('2026-12-20T10:00:00.000Z')
        });

        expect(report).toMatchObject({
            status: 'cutover',
            balanced: true,
            originalsUnchanged: true,
            cutoverAt: '2026-12-20T10:00:00.000Z'
        });
        expect(readAll(home, LEGACY_FILES)).toEqual(originals);
        expect(fs.statSync(ledgerCutoverPath(home)).mode & 0o777).toBe(0o600);
        const mode = resolveMemoryMode(home);
        expect(mode.kind).toBe('ledger');
        expect(openMemoryLedger(home).list().length).toBe(4);

        // Disabling the companion later does not revert to legacy writers.
        configure(home, { origin: 'https://tars.example.ts.net', port: 8443, enabled: false });
        expect(resolveMemoryMode(home).kind).toBe('ledger');
        expect(cutoverLegacyMemory(home, { dryRun: false }).status).toBe('already');
        expect(openMemoryLedger(home).list().length).toBe(4);
    });
});

describe('startLedgerWhenEmpty', () => {
    it('gives a new home a working memory without the companion or a command', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-ledger-bridge-'));
        directories.push(home);
        await new WorkspaceStore(home).ensure();
        write(home, 'data/memory/facts.json', JSON.stringify({ facts: {} }));

        startLedgerWhenEmpty(home);
        startLedgerWhenEmpty(home);

        const memory = MemoryBridge.open(home);
        expect(memory.mode.kind).toBe('ledger');
        const sections = (await memory.promptSections()).join('\n');
        expect(sections).toContain('FIRST RUN');
        expect(sections).toContain('## Keeping memory');
        expect(legacyMemoryWaits(home)).toBe(false);
    });

    it.each([
        ['data/memory/facts.json', '{"facts":{"tool":{"key":"tool","value":"Vim"}}}'],
        ['data/memory/facts.json', 'not json'],
        ['workspace/USER.md', 'Owner prefers metric units'],
        ['data/memory/notes/2026-01-01.md', '# 2026-01-01\n\n- Moved the desk\n']
    ])('waits for the owner when %s has something in it', async (file, content) => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-ledger-bridge-'));
        directories.push(home);
        await new WorkspaceStore(home).ensure();
        write(home, file, content);

        startLedgerWhenEmpty(home);

        expect(resolveMemoryMode(home).kind).toBe('legacy');
        expect(legacyMemoryWaits(home)).toBe(true);
        expect(fs.existsSync(memoryLedgerPath(home))).toBe(false);
        expect(readAll(home, [file])).toEqual([content]);
    });
});

describe('MemoryBridge', () => {
    it('keeps the legacy prompt sections unchanged before cutover', async () => {
        const home = await createLegacyHome();

        const sections = await MemoryBridge.open(home).promptSections();

        expect(sections[0]).toMatch(/^## Identity \(workspace\/SOUL\.md\)/);
        expect(sections.join('\n')).toContain('Owner prefers metric units');
        expect(sections.join('\n')).toContain('Nightly backup runs at 02:00');
        expect(sections.join('\n')).toContain('keep MEMORY and USER PROFILE current');
    });

    it('keeps the imported profile in the prompt and follows later changes in the ledger', async () => {
        const home = await createLegacyHome();
        cutoverLegacyMemory(home, { dryRun: false });
        const bridge = MemoryBridge.open(home);
        const ledger = bridge.ledger;
        if (!ledger) throw new Error('expected ledger mode');
        const changes: MemoryChange[] = [];
        bridge.onChange((change) => changes.push(change));

        const remembered = ledger.remember(OWNER, {
            kind: 'preference',
            value: 'Reply in Spanish'
        }).memory;
        const before = (await bridge.promptSections()).join('\n');
        ledger.correct(OWNER, remembered.id, {
            value: 'Reply in Portuguese',
            expectedRevision: remembered.revision
        });
        const after = (await bridge.promptSections()).join('\n');

        expect(before).toContain('## Identity (workspace/SOUL.md)');
        expect(before).toContain('Reply in Spanish');
        // USER.md and MEMORY.md were always in the prompt. Moving them must not make TARS forget.
        expect(before).toContain('Owner prefers metric units');
        expect(before).toContain('Nightly backup runs at 02:00');
        expect(before).not.toContain('FIRST RUN');
        expect(after).toContain('Reply in Portuguese');
        expect(after).not.toContain('Reply in Spanish');
        const profile = ledger.list().find(({ value }) => value.includes('metric units'))!;
        ledger.forget(OWNER, profile.id, profile.revision);
        expect((await bridge.promptSections()).join('\n')).not.toContain('metric units');
        expect(changes.map((change) => change.type)).toEqual([
            'remembered',
            'corrected',
            'forgotten'
        ]);
    });

    it('recalls scoped evidence per message and nothing for private turns', async () => {
        const home = await createLegacyHome();
        cutoverLegacyMemory(home, { dryRun: false });
        const bridge = MemoryBridge.open(home);

        const block = bridge.recallBlock('Zephyrcraft');

        expect(block).toMatch(
            /^<memory_recall>\n- Owner works on Zephyrcraft \(fact, personal, unconfirmed import/
        );
        expect(bridge.recallBlock('Zephyrcraft', { private: true })).toBe('');
        expect(bridge.recallBlock('nothing-matches-this')).toBe('');
        expect(MemoryBridge.open(home).legacyWriteFence()).not.toBeNull();
    });

    it('exposes no memory in blocked mode and never recalls legacy entries', async () => {
        const home = await createLegacyHome();
        write(home, 'data/memory-ledger-cutover.json', 'not json');

        const bridge = MemoryBridge.open(home);
        const sections = (await bridge.promptSections()).join('\n');

        expect(bridge.mode.kind).toBe('blocked');
        expect(bridge.ledger).toBeNull();
        expect(sections).toContain('## Memory unavailable');
        expect(sections).not.toContain('Owner prefers metric units');
        expect(bridge.recallBlock('Zephyrcraft')).toBe('');
    });
});

describe('legacy write fence', () => {
    it('refuses legacy memory tool writes after cutover in an already running process', async () => {
        const home = await createLegacyHome();
        const tool = new MemoryTool(new WorkspaceStore(home), () => legacyMemoryWriteFence(home));
        cutoverLegacyMemory(home, { dryRun: false });

        const result = await tool.execute('call-1', {
            target: 'user',
            operations: [{ action: 'add', text: 'Late legacy write' }]
        });

        expect(result).toMatchObject({ isError: true });
        expect(fs.readFileSync(path.join(home, 'workspace/USER.md'), 'utf8')).not.toContain(
            'Late legacy write'
        );
    });
});

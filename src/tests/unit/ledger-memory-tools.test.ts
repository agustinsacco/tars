import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { type AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { configure } from '../../companion/preferences.js';
import { MemoryBridge, cutoverLegacyMemory } from '../../memory/ledger-bridge.js';
import { closeMemoryLedgers } from '../../memory/ledger.js';
import { WorkspaceStore } from '../../memory/workspace-store.js';
import {
    memoryRequest,
    onMemorySaved,
    selectMemoryTools,
    withMemoryRequest,
    type MemoryRequest,
    type SavedMemory
} from '../../harness/tools/ledger-memory-tools.js';
import { MemoryTool } from '../../harness/tools/memory-tool.js';

const directories: string[] = [];

function write(home: string, relative: string, content: string): void {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
}

/** Synthetic legacy home; no personal data. */
async function createHome(options: { cutover?: boolean } = {}): Promise<string> {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-ledger-tools-'));
    directories.push(home);
    await new WorkspaceStore(home).ensure();
    write(
        home,
        'data/memory/facts.json',
        JSON.stringify({ facts: { favorite_tool: { key: 'favorite_tool', value: 'Vim' } } })
    );
    write(home, 'workspace/USER.md', 'Owner works on Zephyrcraft');
    configure(home, { origin: 'https://tars.example.ts.net', port: 8443, enabled: true });
    if (options.cutover) cutoverLegacyMemory(home, { dryRun: false });
    return home;
}

function fakeMcpTool(name: string) {
    const execute = vi.fn(async () => ({
        content: [{ type: 'text' as const, text: `legacy ${name}` }],
        details: {}
    }));
    const tool: AgentTool = {
        name,
        label: name,
        description: `legacy ${name}`,
        parameters: Type.Object({}),
        execute
    };
    return { tool, execute };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
    return result.content.map((part) => part.text ?? '').join('\n');
}

function toolNamed(tools: readonly AgentTool[], name: string): AgentTool {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`missing ${name}`);
    return tool;
}

afterEach(() => {
    closeMemoryLedgers();
    for (const directory of directories.splice(0))
        fs.rmSync(directory, { recursive: true, force: true });
});

describe('selectMemoryTools in legacy mode', () => {
    it('keeps legacy tools and fences their writes once cutover happens', async () => {
        const home = await createHome();
        const facts = fakeMcpTool('manage_facts');
        const search = fakeMcpTool('web_search');

        const selected = selectMemoryTools(MemoryBridge.open(home), [facts.tool, search.tool]);
        const fencedFacts = toolNamed(selected.mcpTools, 'manage_facts');
        await fencedFacts.execute('call-1', { action: 'store', key: 'a', value: 'b' });
        cutoverLegacyMemory(home, { dryRun: false });

        expect(selected.memoryTool).toBeInstanceOf(MemoryTool);
        expect(toolNamed(selected.mcpTools, 'web_search')).toBe(search.tool);
        await expect(
            fencedFacts.execute('call-2', { action: 'store', key: 'a', value: 'b' })
        ).rejects.toThrow(/read-only/);
        await fencedFacts.execute('call-3', { action: 'list' });
        expect(facts.execute).toHaveBeenCalledTimes(2);
    });
});

describe('selectMemoryTools in ledger mode', () => {
    it('turns memory tool writes into owner-reviewed suggestions', async () => {
        const home = await createHome({ cutover: true });
        const bridge = MemoryBridge.open(home);
        const ledger = bridge.ledger;
        if (!ledger) throw new Error('expected ledger mode');
        const memoryTool = selectMemoryTools(bridge, []).memoryTool;
        if (!memoryTool) throw new Error('expected memory tool');
        const before = ledger.list().length;

        const result = await memoryTool.execute('call-1', {
            target: 'user',
            operations: [
                { action: 'add', text: 'Owner prefers tea' },
                { action: 'replace', oldText: 'Zephyrcraft', text: 'Owner works on Aurora' }
            ]
        });

        expect(textOf(result)).toContain('2 suggested for the owner to review');
        expect(ledger.list().length).toBe(before);
        const candidates = ledger.listCandidates();
        expect(candidates.map((candidate) => candidate.value)).toEqual([
            'Owner prefers tea',
            'Owner works on Aurora'
        ]);
        expect(candidates[1].currentValue).toBe('Owner works on Zephyrcraft');
        expect(candidates.every((candidate) => candidate.extractor === 'memory')).toBe(true);
    });

    async function ledgerHome() {
        const bridge = MemoryBridge.open(await createHome({ cutover: true }));
        const { ledger } = bridge;
        const { memoryTool } = selectMemoryTools(bridge, []);
        if (!memoryTool || !ledger) throw new Error('expected ledger mode');
        const shown: SavedMemory[] = [];
        const run = async (request: MemoryRequest | undefined, ...operations: unknown[]) =>
            textOf(
                await onMemorySaved(
                    (memory) => shown.push(memory),
                    () =>
                        withMemoryRequest(request, () =>
                            memoryTool.execute('call', { target: 'user', operations } as never)
                        )
                )
            );
        return {
            ledger,
            shown,
            run,
            say: (message: string, ...operations: unknown[]) =>
                run(memoryRequest(message), ...operations),
            values: () => ledger.list().map(({ value }) => value),
            waiting: () => ledger.listCandidates().map(({ value }) => value)
        };
    }
    const add = (text: string) => ({ action: 'add', text });

    it('saves at once what the owner typed, asked or not, and shows each one', async () => {
        const { ledger, shown, say, values, waiting } = await ledgerHome();
        const tea = 'Owner likes jasmine tea';
        expect(await say('Remember that I like jasmine tea', add(tea))).toContain('1 saved');
        const ana = 'Sister Ana moved to Lisbon';
        const guess = 'Sister Ana found a good job in Lisbon';
        expect(
            await say('btw my sister Ana moved to Lisbon last week', add(ana), add(guess))
        ).toMatch(/1 saved.*1 suggested/);
        expect(values()).toEqual(expect.arrayContaining([tea, ana]));
        expect(shown.map(({ text }) => text)).toEqual([tea, ana]);
        expect(ledger.savedNote(shown[1].id, shown[1].revision).state).toBe('saved');
        expect(waiting()).toEqual([guess]);
    });

    it('only suggests what the owner did not type', async () => {
        const { shown, run, say, values, waiting } = await ledgerHome();
        const before = values();
        const fact = 'Owner is allergic to peanuts';
        // A guess, a voice or relay turn, a quoted text, a changed number and a pasted mail.
        await say('What should I cook tonight?', add(fact));
        await run(undefined, add('Owner parks on level 2'));
        await say('> I moved to Berlin\nwhat do you think of this?', add('Owner moved to Berlin'));
        await say('My flat is number 42', add('Owner flat is number 24'));
        await say(
            `${'Dear customer, '.repeat(120)} your office is in Rome`,
            add('Owner office is in Rome')
        );
        expect(values()).toEqual(before);
        expect(shown).toEqual([]);
        expect(waiting()).toHaveLength(5);
    });

    it('replaces an entry when the owner says that it changed, and Undo brings it back', async () => {
        const { ledger, shown, say, values } = await ledgerHome();
        await say('I moved, now working on Aurora', {
            action: 'replace',
            oldText: 'Zephyrcraft',
            text: 'Owner now working on Aurora'
        });
        expect(values()).toContain('Owner now working on Aurora');
        const [{ id, revision, was }] = shown;
        expect(was).toBe('Owner works on Zephyrcraft');
        ledger.undo({ principal: 'owner' }, id, revision);
        expect(values()).toContain('Owner works on Zephyrcraft');
        expect(ledger.savedNote(id, revision).state).toBe('undone');
    });

    it('does not save the same fact twice, or again after Undo, or a credential', async () => {
        const { ledger, shown, say, values, waiting } = await ledgerHome();
        const message = 'my dentist is Dr. Vega on Oak street';
        const fact = 'Dentist: Dr. Vega, Oak street';
        await say(message, add(fact));
        expect(await say(message, add('Owner’s dentist is Dr Vega on Oak street'))).toContain(
            '1 already remembered'
        );
        const [{ id, revision }] = shown;
        ledger.undo({ principal: 'owner' }, id, revision);
        expect(await say(message, add(fact))).toContain('declined or forgotten by the owner');
        expect(values()).not.toContain(fact);

        const key = 'sk-' + 'a1B2'.repeat(12);
        expect(await say(`my api key is ${key}`, add(`API key is ${key}`))).toContain('not kept');
        expect(JSON.stringify([values(), waiting()])).not.toContain(key);
        expect(await say('my bank PIN is 4821', add('Bank PIN 4821'))).toContain('not kept');
        expect(shown).toHaveLength(1);
        // A message that only names a password waits for the owner.
        await say('my password manager is on the NAS', add('Password manager is on the NAS'));
        expect(shown).toHaveLength(1);
    });

    it('checks the key and the value of a fact together for a credential', async () => {
        const bridge = MemoryBridge.open(await createHome({ cutover: true }));
        const [facts] = selectMemoryTools(bridge, [fakeMcpTool('manage_facts').tool]).mcpTools;
        for (const message of ['my bank pin is 4821', 'Remember that my bank pin is 4821']) {
            const result = await withMemoryRequest(memoryRequest(message), () =>
                facts.execute('call', { action: 'store', key: 'bank_pin', value: '4821' } as never)
            );
            expect(textOf(result)).toContain('not kept');
        }
        const { ledger } = bridge;
        expect(JSON.stringify([ledger?.list(), ledger?.listCandidates()])).not.toContain('4821');
    });

    it('forgets only when the owner’s own message asks', async () => {
        const { say, values } = await ledgerHome();
        const tea = 'Owner likes jasmine tea';
        const remove = { action: 'remove', oldText: tea };
        await say('Remember that I like jasmine tea', add(tea));
        await say('Remember that I like jasmine tea', remove);
        expect(values()).toContain(tea);
        await say('Please forget that I like jasmine tea', remove);
        expect(values()).not.toContain(tea);
    });

    it('refuses model forgets and suggests nothing from an invalid batch', async () => {
        const home = await createHome({ cutover: true });
        const bridge = MemoryBridge.open(home);
        const memoryTool = selectMemoryTools(bridge, []).memoryTool;
        if (!memoryTool || !bridge.ledger) throw new Error('expected ledger mode');

        const result = await memoryTool.execute('call-1', {
            target: 'user',
            operations: [
                { action: 'add', text: 'Owner prefers tea' },
                { action: 'remove', oldText: 'Zephyrcraft' }
            ]
        });

        expect(result).toMatchObject({ isError: true });
        expect(textOf(result)).toContain('Nothing was changed');
        expect(bridge.ledger.listCandidates()).toEqual([]);
        expect(bridge.ledger.list().some((m) => m.value.includes('Zephyrcraft'))).toBe(true);
    });

    it('serves the legacy MCP tool names from the ledger', async () => {
        const home = await createHome({ cutover: true });
        const bridge = MemoryBridge.open(home);
        const ledger = bridge.ledger;
        if (!ledger) throw new Error('expected ledger mode');
        const legacyFacts = fakeMcpTool('manage_facts');
        const legacyNotes = fakeMcpTool('manage_notes');
        const tools = selectMemoryTools(bridge, [legacyFacts.tool, legacyNotes.tool]).mcpTools;
        const facts = toolNamed(tools, 'manage_facts');
        const notes = toolNamed(tools, 'manage_notes');

        const listed = await facts.execute('c1', { action: 'list' });
        const stored = await facts.execute('c2', {
            action: 'store',
            key: 'favorite_tool',
            value: 'Helix'
        });
        const deleted = await facts.execute('c3', { action: 'delete', key: 'favorite_tool' });
        const noted = await notes.execute('c4', { action: 'add', queryOrContent: 'Met Sam' });
        const found = await notes.execute('c5', {
            action: 'search',
            queryOrContent: 'Zephyrcraft'
        });

        expect(legacyFacts.execute).not.toHaveBeenCalled();
        expect(legacyNotes.execute).not.toHaveBeenCalled();
        expect(textOf(listed)).toContain('favorite_tool: Vim');
        expect(textOf(stored)).toContain('suggested for the owner to review');
        expect(deleted).toMatchObject({ isError: true });
        expect(textOf(noted)).toContain('suggested for the owner to review');
        expect(textOf(found)).toContain('Owner works on Zephyrcraft');
        // Inserts can share a timestamp. The UUID tie-breaker does not imply insertion order.
        const candidates = ledger.listCandidates();
        expect(candidates).toHaveLength(2);
        const factCandidate = candidates.find(
            (candidate) => candidate.value === 'favorite_tool: Helix'
        );
        const noteCandidate = candidates.find((candidate) => candidate.kind === 'episode');
        expect(factCandidate).toMatchObject({
            value: 'favorite_tool: Helix',
            currentValue: 'favorite_tool: Vim'
        });
        expect(noteCandidate).toMatchObject({ kind: 'episode', value: 'Met Sam' });
        expect(ledger.list().some((m) => m.value === 'favorite_tool: Vim')).toBe(true);
    });

    it('does not add ledger tools for an explicitly disabled extension', async () => {
        const home = await createHome({ cutover: true });

        const selected = selectMemoryTools(MemoryBridge.open(home), []);

        expect(selected.mcpTools).toEqual([]);
        expect(selected.memoryTool?.name).toBe('memory');
    });
});

describe('selectMemoryTools in blocked mode', () => {
    it('exposes no memory writer at all', async () => {
        const home = await createHome();
        write(home, 'data/memory-ledger-cutover.json', 'not json');
        const facts = fakeMcpTool('manage_facts');
        const search = fakeMcpTool('web_search');

        const selected = selectMemoryTools(MemoryBridge.open(home), [facts.tool, search.tool]);

        expect(selected.memoryTool).toBeNull();
        expect(selected.mcpTools.map((tool) => tool.name)).toEqual(['web_search']);
    });
});

describe('memoryRequest', () => {
    it.each([
        ['Remember that I park on level 2', true, false],
        ['Recordá que mi vuelo sale el lunes', true, false],
        ['Don’t forget my shoe size is 43', true, false],
        ['Book it, and save this for later', true, false],
        ['Forget my old address', false, true],
        ['Please forget that', false, true],
        ['Borrá ese recuerdo', false, true],
        ['Delete that from your memory', false, true],
        ['Do you remember my shoe size?', false, false],
        ['What did you forget?', false, false],
        ['¿Te acuerdas de mi talla?', false, false],
        ['I always forget where I park', false, false],
        ['What is on my calendar?', false, false]
    ])('%s', (text, save, forget) => {
        expect(memoryRequest(text)).toMatchObject({ save, forget });
    });
});

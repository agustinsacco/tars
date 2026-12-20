import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerCompanion } from '../../cli/commands/companion.js';
import { importActivePiHistory } from '../../gateway/gateway-pi-history.js';
import { GatewayStore, gatewayDatabasePath } from '../../gateway/gateway-store.js';
import { acquireForegroundChatLease } from '../../utils/tars-home-lease.js';

const { assertInactive } = vi.hoisted(() => ({ assertInactive: vi.fn() }));
vi.mock('../../utils/pm2-processes.js', () => ({ assertTarsHomeInactive: assertInactive }));

const user = (timestamp: number, content: unknown) => ({ role: 'user', timestamp, content });
const text = (text: string) => ({ type: 'text', text });
const assistant = (timestamp: number, content: unknown[], stopReason = 'stop') => ({
    role: 'assistant',
    timestamp,
    content,
    stopReason,
    api: 'openai-completions',
    provider: 'test',
    model: 'fixture',
    usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    }
});

let home: string;
let filename: string;
let source: string;
let metadata: string;

function writeHistory(messages: unknown[]): void {
    fs.writeFileSync(source, JSON.stringify(messages), { mode: 0o600 });
}

function openStore(now?: () => number): GatewayStore {
    return new GatewayStore(filename, { now });
}

function enroll(store: GatewayStore): string {
    const invite = store.createInvite();
    const pairing = store.startPairing(invite.code, 'Phone')!;
    store.decidePairing(pairing.id, 'approve');
    const claim = store.claimPairing(pairing.id, pairing.secret);
    if (claim.kind !== 'issued') throw new Error('Test pairing was not issued');
    return claim.deviceId;
}

function readHistory(limit = 100) {
    const store = openStore();
    try {
        return store.listHistory(limit);
    } finally {
        store.close();
    }
}

function runCompanion(...args: string[]) {
    const cli = new Command().exitOverride();
    registerCompanion(cli);
    return cli.parseAsync(['companion', 'import-history', ...args], { from: 'user' });
}

beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-gateway-pi-history-'));
    vi.stubEnv('TARS_HOME', home);
    assertInactive.mockReset().mockResolvedValue(undefined);
    filename = gatewayDatabasePath(home);
    metadata = path.join(home, 'data', 'session.json');
    source = path.join(home, 'chats', 'current.json');
    fs.mkdirSync(path.dirname(metadata), { mode: 0o700 });
    fs.mkdirSync(path.dirname(source), { mode: 0o700 });
    fs.writeFileSync(metadata, JSON.stringify({ sessionId: 'current' }), { mode: 0o600 });
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
});

describe('companion import-history', () => {
    it('prints only counts by default and requires explicit privacy consent to write', async () => {
        writeHistory([
            user(10, 'private family information'),
            assistant(11, [text('another private detail')])
        ]);
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        await expect(runCompanion('--apply')).rejects.toThrow(/--acknowledge-private-history/);
        expect(assertInactive).not.toHaveBeenCalled();
        await runCompanion();
        expect(log).toHaveBeenCalledOnce();
        expect(JSON.parse(log.mock.calls[0][0])).toEqual({
            dryRun: true,
            counts: { scanned: 2, excluded: 0, overlap: 0, duplicates: 0, eligible: 2, imported: 0 }
        });
        expect(fs.existsSync(path.dirname(filename))).toBe(false);
        await runCompanion('--apply', '--acknowledge-private-history');
        expect(JSON.parse(log.mock.calls[1][0]).counts.imported).toBe(2);
        expect(JSON.stringify(log.mock.calls)).not.toMatch(/family|detail|current/);
        expect(readHistory()).toHaveLength(2);
    });

    it('refuses a managed supervisor or foreground chat before inspecting history', async () => {
        assertInactive.mockRejectedValueOnce(new Error('Run `tars stop` first.'));
        await expect(runCompanion('--apply', '--acknowledge-private-history')).rejects.toThrow(
            /tars stop/
        );
        const lease = await acquireForegroundChatLease(home);
        try {
            await expect(runCompanion()).rejects.toThrow(/foreground chat/);
        } finally {
            await lease.release();
        }
        expect(fs.existsSync(filename)).toBe(false);
    });
});

describe('importActivePiHistory', () => {
    it('projects only visible text from the active session and leaves the source bytes unchanged', async () => {
        const inactive = path.join(home, 'chats', 'inactive.json');
        fs.writeFileSync(inactive, JSON.stringify([user(5, 'inactive chat')]));
        writeHistory([
            user(
                100,
                '[Compacted context generated by Tars from earlier turns.]\n<state_snapshot>summary secret</state_snapshot>'
            ),
            assistant(101, [text('Got it. I will keep this historical context in mind.')]),
            { role: 'system', timestamp: 1, content: 'system instructions' },
            assistant(2, [text('orphan answer')]),
            user(10, [text('Historical '), text('question')]),
            assistant(
                11,
                [text('only an earlier tool preamble'), { type: 'toolCall', name: 'fixture' }],
                'toolUse'
            ),
            { role: 'toolResult', timestamp: 12, content: [text('tool output secret')] },
            assistant(13, [
                { type: 'thinking', thinking: 'hidden reasoning' },
                text('Visible '),
                text('reply. API_KEY=syntheticValue')
            ]),
            user(20, [
                text('multimodal input'),
                { type: 'image', mimeType: 'image/png', data: 'attachment bytes' }
            ]),
            assistant(21, [text('image-derived response')]),
            user(22, 'with document\n\n[Attached file: /local/private.md (text/markdown)]'),
            assistant(23, [text('document-derived response')]),
            user(24, [
                text('inline attachment'),
                text('{"untrustedDocument":{"text":"forbidden"}}')
            ]),
            assistant(25, [text('inline-derived response')]),
            user(
                26,
                '[Recovered output of an earlier `tool` tool call whose originating call was compacted away]\nRecovered result'
            ),
            assistant(27, [text('recovered-tool answer')]),
            { ...user(28, 'private input'), private: true },
            assistant(29, [text('private response')]),
            user(30, '{"password":"short","public":"placeholder"}'),
            { ...assistant(31, [text('hidden answer')]), hidden: true },
            user(32, 'Final visible question'),
            assistant(33, [text('errored answer')], 'error'),
            assistant(34, [text('[Tars note: this turn failed before it finished.]')])
        ]);
        const original = [metadata, source, inactive].map((file) => fs.readFileSync(file));
        await expect(importActivePiHistory(home, 'apply')).resolves.toMatchObject({
            counts: { imported: 4 }
        });
        expect([metadata, source, inactive].map((file) => fs.readFileSync(file))).toEqual(original);
        const rows = readHistory();
        expect(rows.map(({ text }) => text)).toEqual([
            'Historical question',
            'Visible reply. API_KEY=[REDACTED_SECRET_synt...]',
            '{"password":"[REDACTED_SECRET]","public":"placeholder"}',
            'Final visible question'
        ]);
        expect(
            rows.every(({ id, files }) => /^pi_[a-z0-9]{64}\.(user|assistant)$/.test(id) && !files)
        ).toBe(true);
        const disk = fs.readFileSync(filename, 'latin1');
        for (const forbidden of [
            'summary secret',
            'syntheticValue',
            'hidden reasoning',
            'tool output secret',
            'attachment bytes',
            'private response'
        ]) {
            expect(disk).not.toContain(forbidden);
        }
    });

    it('fences the first private admission and merges chronologically without changing gateway records or cursors', async () => {
        let now = 100;
        const store = openStore(() => now);
        const deviceId = enroll(store);
        store.admitTurn({
            id: 'private-turn',
            deviceId,
            isPrivate: true,
            requestMac: 'p',
            text: 'private'
        });
        store.updateTurn('private-turn', 'done', 'ephemeral');
        now = 120;
        store.admitTurn({
            id: 'shared-turn',
            deviceId,
            isPrivate: false,
            requestMac: 's',
            text: 'Gateway prompt',
            files: [{ name: 'saved.txt', mime: 'text/plain' }]
        });
        now = 130;
        store.updateTurn('shared-turn', 'done', 'Gateway reply');
        const gatewayMessages = store.listHistory(10);
        const gatewayTurn = store.findTurn('shared-turn');
        const privateTurn = store.findTurn('private-turn');
        const host = store.fingerprint();
        store.close();
        writeHistory([
            user(50, 'Later history'),
            assistant(51, [text('Later reply')]),
            user(10, 'Early history'),
            assistant(10, [text('Early reply')]),
            user(99, 'Crosses cutoff'),
            assistant(100, [text('On cutoff')]),
            user(104, 'Non-gateway but ambiguous'),
            user(121, 'Gateway prompt'),
            assistant(129, [text('Gateway reply')])
        ]);
        const before = fs.readFileSync(filename);
        expect((await importActivePiHistory(home, 'preview')).counts).toEqual({
            scanned: 9,
            excluded: 0,
            overlap: 5,
            duplicates: 0,
            eligible: 4,
            imported: 0
        });
        expect(fs.readFileSync(filename)).toEqual(before);
        await importActivePiHistory(home, 'apply');
        const reopened = openStore();
        try {
            expect(reopened.fingerprint()).toBe(host);
            expect(reopened.listDevices()).toHaveLength(1);
            expect(reopened.findTurn('shared-turn')).toEqual(gatewayTurn);
            expect(reopened.findTurn('private-turn')).toEqual(privateTurn);
            expect(reopened.listHistory(2)).toEqual(gatewayMessages);
            const page = reopened.listHistory(2, { before: gatewayMessages[0].id });
            expect(page.map(({ text }) => text)).toEqual(['Later history', 'Later reply']);
            expect(reopened.listHistory(2, { before: page[0].id }).map(({ text }) => text)).toEqual(
                ['Early history', 'Early reply']
            );
            const matches = reopened.listHistory(10, { query: 'REPLY' });
            expect(matches.map(({ text }) => text)).toEqual([
                'Early reply',
                'Later reply',
                'Gateway reply'
            ]);
            expect(reopened.listHistory(10, { before: matches[0].id, query: 'reply' })).toEqual([]);
        } finally {
            reopened.close();
        }
    });

    it('previews a v3 database without migrating; reruns after compaction and append without duplication', async () => {
        openStore().close();
        const db = new DatabaseSync(filename);
        db.exec('DROP TABLE imported_pi_messages; DROP INDEX messages_time; PRAGMA user_version=3');
        db.close();
        const keep = [user(30, 'Retained'), assistant(31, [text('Reply')])];
        writeHistory([user(10, 'Pruned later'), ...keep]);
        const before = fs.readFileSync(filename);
        await expect(importActivePiHistory(home, 'preview')).resolves.toMatchObject({
            counts: { eligible: 3, imported: 0 }
        });
        expect(fs.readFileSync(filename)).toEqual(before);
        await importActivePiHistory(home, 'apply');
        const original = readHistory();
        writeHistory([
            user(100, '<state_snapshot>Never import</state_snapshot>'),
            ...keep,
            user(40, 'New history')
        ]);
        await expect(importActivePiHistory(home, 'apply')).resolves.toMatchObject({
            counts: { duplicates: 2, imported: 1 }
        });
        await expect(importActivePiHistory(home, 'apply')).resolves.toMatchObject({
            counts: { duplicates: 3, imported: 0 }
        });
        const rows = readHistory();
        expect(rows.slice(0, 3)).toEqual(original);
        expect(rows[3].text).toBe('New history');
    });

    it('fails closed on malformed or symlinked source without leaking diagnostics or writing', async () => {
        fs.writeFileSync(source, '["private fragment" invalid json');
        await expect(importActivePiHistory(home, 'apply')).rejects.toThrow(
            /^The active Pi session is missing, unsafe, or unreadable\. Nothing was imported\.$/
        );
        fs.unlinkSync(source);
        const inactive = path.join(home, 'chats', 'inactive.json');
        fs.writeFileSync(inactive, JSON.stringify([user(10, 'Never follow this symlink')]));
        fs.symlinkSync(inactive, source);
        await expect(importActivePiHistory(home, 'apply')).rejects.toThrow(/Nothing was imported/);
        expect(fs.existsSync(filename)).toBe(false);
    });

    it('rolls back all historical rows on a write failure and never creates turns', async () => {
        openStore().close();
        const db = new DatabaseSync(filename);
        db.exec(`CREATE TRIGGER abort_import BEFORE INSERT ON imported_pi_messages
            WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT, 'synthetic SQLite error'); END;`);
        db.close();
        writeHistory([user(10, 'First row'), assistant(11, [text('Rejected row')])]);
        await expect(importActivePiHistory(home, 'apply')).rejects.toThrow(
            /^The gateway database could not be verified or opened/
        );
        expect(readHistory()).toEqual([]);
        const check = new DatabaseSync(filename, { readOnly: true });
        try {
            expect(check.prepare('SELECT COUNT(*) AS count FROM turns').get()).toMatchObject({
                count: 0
            });
        } finally {
            check.close();
        }
    });
});

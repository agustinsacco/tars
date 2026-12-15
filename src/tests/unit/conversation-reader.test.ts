import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    SessionConversationReader,
    type ConversationPage
} from '../../relay/conversation-reader.js';
import { RelayError } from '../../relay/protocol.js';

const SESSION_ID = '3f1c2d4e-0000-4000-8000-000000000abc';
const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz123456';
let home: string;

const usage = {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
};
function user(text: string, timestamp = 1_700_000_000_000) {
    return { role: 'user', content: text, timestamp };
}
function assistant(text: string, toolNames: string[] = []) {
    return {
        role: 'assistant',
        content: [
            { type: 'thinking', thinking: 'private reasoning' },
            ...(text ? [{ type: 'text', text }] : []),
            ...toolNames.map((name, index) => ({
                type: 'toolCall',
                id: `call-${index}`,
                name,
                arguments: {}
            }))
        ],
        api: 'test',
        provider: 'test',
        model: 'test',
        usage,
        stopReason: toolNames.length ? 'toolUse' : 'stop',
        timestamp: 1_700_000_000_000
    };
}
function toolResult(toolName: string, text: string) {
    return {
        role: 'toolResult',
        toolCallId: 'call-0',
        toolName,
        content: [{ type: 'text', text }],
        isError: false,
        timestamp: 1_700_000_000_000
    };
}
function writeHistory(messages: unknown[], sessionFile = true): string {
    const chats = path.join(home, 'chats');
    fs.mkdirSync(chats, { recursive: true });
    const file = path.join(chats, `${SESSION_ID}.json`);
    fs.writeFileSync(file, JSON.stringify(messages));
    if (sessionFile) {
        fs.mkdirSync(path.join(home, 'data'), { recursive: true });
        fs.writeFileSync(
            path.join(home, 'data', 'session.json'),
            JSON.stringify({ sessionId: SESSION_ID })
        );
    }
    return file;
}
function reader(exposeConversation = true) {
    return new SessionConversationReader({
        homeDir: home,
        sessionFilePath: path.join(home, 'data', 'session.json'),
        exposeConversation
    });
}

beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-'));
});
afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
});

describe('SessionConversationReader', () => {
    it('pages user and assistant text newest first with a stable index cursor', async () => {
        // ARRANGE
        const file = writeHistory([
            user('one'),
            assistant('two'),
            user('three'),
            assistant('four'),
            user('five')
        ]);

        // ACT
        const first = await reader().page(undefined, 2, false, 5500);
        // New turns appended between pages must not move older pages.
        const grown = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown[];
        fs.writeFileSync(file, JSON.stringify([...grown, assistant('six'), user('seven')]));
        const second = await reader().page(first.nextBefore ?? undefined, 2, false, 5500);
        const third = await reader().page(second.nextBefore ?? undefined, 2, false, 5500);

        // ASSERT
        expect(first.sessionId).toBe(SESSION_ID);
        expect(first.turns.map((t) => [t.turn, t.role, t.text])).toEqual([
            [4, 'user', 'five'],
            [3, 'assistant', 'four']
        ]);
        expect(first.turns[0].at).toBe(new Date(1_700_000_000_000).toISOString());
        expect(first.nextBefore).toBe(3);
        expect(second.turns.map((t) => t.text)).toEqual(['three', 'two']);
        expect(third.turns.map((t) => t.text)).toEqual(['one']);
        expect(third.nextBefore).toBeNull();
    });

    it('scrubs secrets and hides thinking and tools unless asked', async () => {
        // ARRANGE
        writeHistory([
            user(`my key is ${SECRET}`),
            assistant('', ['gmail_search']),
            toolResult('gmail_search', `${'x'.repeat(300)} ${SECRET}`),
            assistant('Found it.')
        ]);

        // ACT
        const plain = await reader().page(undefined, 10, false, 5500);
        const withTools = await reader().page(undefined, 10, true, 5500);

        // ASSERT
        expect(plain.turns.map((t) => t.text)).toEqual([
            'Found it.',
            expect.stringContaining('[REDACTED_SECRET')
        ]);
        expect(JSON.stringify(plain)).not.toContain(SECRET);
        expect(JSON.stringify(plain)).not.toContain('private reasoning');
        expect(withTools.turns.map((t) => t.role)).toEqual([
            'assistant',
            'tool',
            'assistant',
            'user'
        ]);
        expect(withTools.turns[1].text.startsWith('gmail_search: ')).toBe(true);
        expect(Array.from(withTools.turns[1].text).length).toBeLessThanOrEqual(
            'gmail_search: '.length + 201
        );
        expect(withTools.turns[2].text).toBe('[tool calls: gmail_search]');
        expect(JSON.stringify(withTools)).not.toContain(SECRET);
    });

    it('never exceeds the byte ceiling and cuts only a turn larger than a page', async () => {
        // ARRANGE
        writeHistory([user('a'.repeat(400)), assistant('é'.repeat(9000)), user('short')]);
        const bytes = (page: ConversationPage) => Buffer.byteLength(JSON.stringify(page));

        // ACT
        const first = await reader().page(undefined, 10, false, 1000);
        const second = await reader().page(first.nextBefore ?? undefined, 10, false, 1000);
        const third = await reader().page(second.nextBefore ?? undefined, 10, false, 1000);

        // ASSERT: the big turn starts its own page instead of being cut after 'short'
        expect(first.turns.map((t) => t.text)).toEqual(['short']);
        expect(second.turns).toHaveLength(1);
        expect(second.turns[0].text.endsWith('…[truncated]')).toBe(true);
        expect(third.turns.map((t) => t.turn)).toEqual([0]);
        for (const page of [first, second, third]) expect(bytes(page)).toBeLessThanOrEqual(1000);
    });

    it('returns the last text turns oldest first for context, each cut', async () => {
        // ARRANGE
        writeHistory([
            user('one'),
            assistant('', ['tool']),
            toolResult('tool', 'result'),
            assistant('b'.repeat(50)),
            user('three')
        ]);

        // ACT
        const tail = await reader().tail(2, 10);

        // ASSERT
        expect(tail.map((t) => [t.turn, t.text])).toEqual([
            [3, `${'b'.repeat(10)}…`],
            [4, 'three']
        ]);
    });

    it('reads without a session and never writes or repairs the history file', async () => {
        // ARRANGE: an unpaired tool result the engine would repair on load
        const file = writeHistory([user('hi'), toolResult('orphan', 'x')]);
        const before = fs.readFileSync(file, 'utf8');
        fs.rmSync(path.join(home, 'data', 'session.json'));

        // ACT
        const noSession = await reader().page(undefined, 5, false, 5500);
        writeHistory([user('hi'), toolResult('orphan', 'x')]);
        const page = await reader().page(undefined, 5, true, 5500);

        // ASSERT
        expect(noSession).toEqual({ sessionId: null, turns: [], nextBefore: null });
        expect(page.turns).toHaveLength(2);
        expect(fs.readFileSync(file, 'utf8')).toBe(before);
        expect(fs.readdirSync(path.join(home, 'chats'))).toEqual([`${SESSION_ID}.json`]);
    });

    it('prefers the live session id from the session manager', async () => {
        // ARRANGE
        writeHistory([user('live')], false);
        const live = new SessionConversationReader({
            homeDir: home,
            sessionFilePath: path.join(home, 'data', 'missing.json'),
            sessionManager: { getStats: () => ({ sessionId: SESSION_ID }) as never },
            exposeConversation: true
        });

        // ACT
        const page = await live.page(undefined, 5, false, 5500);

        // ASSERT
        expect(page.turns.map((t) => t.text)).toEqual(['live']);
    });

    it('reports unreadable history as unavailable for history and empty for context', async () => {
        // ARRANGE
        writeHistory([]);
        fs.writeFileSync(path.join(home, 'chats', `${SESSION_ID}.json`), '{not json');

        // ACT / ASSERT
        await expect(reader().page(undefined, 5, false, 5500)).rejects.toMatchObject({
            code: 'unavailable'
        });
        expect(await reader().tail(4, 400)).toEqual([]);
    });

    it('is unavailable when the owner turned exposeConversation off', async () => {
        // ARRANGE
        writeHistory([user('private')]);

        // ACT
        const error = await reader(false)
            .page(undefined, 5, false, 5500)
            .catch((caught: unknown) => caught);

        // ASSERT
        expect(error).toBeInstanceOf(RelayError);
        expect((error as RelayError).code).toBe('unavailable');
        expect(await reader(false).tail(4, 400)).toEqual([]);
    });
});

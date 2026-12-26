import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    applyChanges,
    followTurns,
    withLiveTurns,
    type Cursor,
    type LiveTurn,
    type TurnChanges
} from '../src/turnFeed.ts';

const at = '2026-12-24T10:00:00.000Z';
const turn = (id: string, rest: Partial<LiveTurn> = {}): LiveTurn => ({
    seq: 1,
    id,
    origin: 'discord',
    at,
    text: `Ask ${id}`,
    state: 'running',
    steps: [],
    ...rest
});
const changes = (seq: number, turns: LiveTurn[] = [], reset = false): TurnChanges => ({
    epoch: 'one',
    seq,
    reset,
    turns
});

test('a later snapshot replaces an earlier one in place, and a reset replaces everything', () => {
    const first = applyChanges([], changes(2, [turn('a'), turn('b')], true));
    const next = applyChanges(first, changes(3, [turn('a', { state: 'done', reply: 'Hi' })]));
    assert.deepEqual(
        next.map(({ id, state }) => [id, state]),
        [
            ['a', 'done'],
            ['b', 'running']
        ]
    );
    assert.deepEqual(applyChanges(next, changes(1, [turn('c')], true)), [turn('c')]);
});

test('old finished turns are dropped, and an unfinished one never is', () => {
    const many = Array.from({ length: 100 }, (_, i) => turn(`t${i}`, { state: 'done' }));
    const kept = applyChanges([turn('open')], changes(9, many));
    assert.equal(kept.length, 61);
    assert.equal(kept[0].id, 'open');
    assert.equal(kept.at(-1)!.id, 't99');
});

test('live turns fill the gap until history has them, and saved messages win', () => {
    const saved = [{ id: 'a.user', role: 'user' as const, text: 'Saved', at, origin: 'discord' }];
    const step = { id: '1', name: 'bash', label: 'Shell', state: 'done' as const, elapsedMs: 3 };
    const rows = withLiveTurns(
        saved,
        [
            turn('a', { state: 'cancelled', steps: [step] }),
            turn('b', { state: 'done', reply: 'Noon', steps: [step], finishedAt: at }),
            turn('c', { origin: 'relay', from: 'Agent on bee1' }),
            turn('d', { origin: 'app', from: 'Phone' })
        ],
        [
            { id: 'd.user', role: 'user', text: 'Duplicate', at },
            { id: 'e.user', role: 'user', text: 'Just sent', at }
        ]
    );
    assert.deepEqual(rows, [
        { ...saved[0], outcome: 'cancelled', tools: [step] },
        { id: 'b.user', role: 'user', text: 'Ask b', at, origin: 'discord' },
        { id: 'b.assistant', role: 'assistant', text: 'Noon', at, tools: [step] },
        { id: 'c.user', role: 'user', text: 'Ask c', at, origin: 'relay', from: 'Agent on bee1' },
        { id: 'd.user', role: 'user', text: 'Ask d', at },
        { id: 'e.user', role: 'user', text: 'Just sent', at }
    ]);
});

/** Plays `replies` in order, then aborts. */
async function follow(replies: (unknown | Error)[], cursor: Cursor = { after: 0 }) {
    const controller = new AbortController();
    const asked: object[] = [];
    const seen: [number, boolean][] = [];
    const troubles: number[] = [];
    const waits: number[] = [];
    await followTurns(
        async (body) => {
            asked.push(body);
            if (!replies.length) {
                controller.abort();
                throw new DOMException('Aborted', 'AbortError');
            }
            const reply = replies.shift();
            if (reply instanceof Error) throw reply;
            return reply;
        },
        cursor,
        {
            changes: ({ seq }, first) => seen.push([seq, first]),
            trouble: (failures) => troubles.push(failures)
        },
        controller.signal,
        async (ms) => void waits.push(ms)
    );
    return { asked, seen, troubles, waits, cursor };
}

test('reads at once, then waits for changes after the last one it saw', async () => {
    const { asked, seen, waits, cursor } = await follow([
        changes(4, [turn('a')], true),
        changes(6, [turn('a')]),
        changes(6)
    ]);
    assert.deepEqual(asked, [
        { after: 0, wait: false },
        { epoch: 'one', after: 4, wait: true },
        { epoch: 'one', after: 6, wait: true },
        { epoch: 'one', after: 6, wait: true }
    ]);
    assert.deepEqual(seen, [
        [4, true],
        [6, false],
        [6, false]
    ]);
    // An empty answer that came back immediately must not turn into a busy loop.
    assert.deepEqual(waits, [1000]);
    // Resuming continues from the same place.
    const resumed = await follow([changes(7, [turn('a')])], cursor);
    assert.deepEqual(resumed.asked[0], { epoch: 'one', after: 6, wait: true });
});

test('backs off after failures, and stops on an older host or a revoked device', async () => {
    const lost = () => Object.assign(Error('lost'), { status: 0 });
    const { troubles, waits, seen } = await follow([lost(), lost(), changes(1), lost()]);
    assert.deepEqual(troubles, [1, 2, 1]);
    assert.deepEqual(waits, [1000, 2000, 1000]);
    assert.equal(seen.length, 1);
    for (const status of [401, 404]) {
        const { asked, troubles } = await follow([Object.assign(Error('no'), { status })]);
        assert.equal(asked.length, 1);
        assert.deepEqual(troubles, []);
    }
    assert.equal((await follow([{}])).asked.length, 1);
});

test('an alert is a reply without a question, and saved memories come with the reply', () => {
    const saved = [{ id: 'mem_1', revision: 1, text: 'Lives in Rome', state: 'saved' as const }];
    const rows = withLiveTurns(
        [],
        [
            turn('p', { origin: 'pulse', text: '', state: 'done', reply: '**The bill**' }),
            turn('d', { state: 'done', reply: 'Nice.', saved }),
            turn('x', { state: 'cancelled', saved })
        ],
        []
    );
    assert.deepEqual(
        rows.map(({ id, origin, saved }) => [id, origin, saved?.length]),
        [
            ['p.assistant', 'pulse', undefined],
            ['d.user', 'discord', undefined],
            ['d.assistant', undefined, 1],
            ['x.user', 'discord', 1]
        ]
    );
    // The note arrives after history already has the reply.
    const history = [{ id: 'd.assistant', role: 'assistant' as const, text: 'Nice.', at }];
    const live = [turn('d', { state: 'done', reply: 'Nice.', saved })];
    assert.deepEqual(
        withLiveTurns(history, live, []).find((row) => row.id === 'd.assistant'),
        {
            ...history[0],
            saved
        }
    );
});

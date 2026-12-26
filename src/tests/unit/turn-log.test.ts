import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_TTL_MS, ApprovalError, Approvals } from '../../harness/approvals.js';
import {
    buildTurnContext,
    alertOpener,
    isAlertOpener,
    isTurnContext,
    isTyped,
    storedOrigin,
    VOICE_HINT,
    withoutTurnContext
} from '../../harness/turn-context.js';
import { MAX_STEPS, TurnLog, type TurnSnapshot } from '../../harness/turn-log.js';

beforeEach(() => void vi.useFakeTimers({ now: new Date('2030-01-01T12:00:00Z') }));
afterEach(() => void vi.useRealTimers());

const step = (id: string, state: 'running' | 'done' = 'running') => ({
    id,
    name: 'bash',
    label: 'Shell',
    state
});

describe('TurnLog', () => {
    it('gives a late reader the whole turn, then only what changed', () => {
        const log = new TurnLog();
        const turn = log.open({ id: 'a', origin: 'discord', text: 'Hi' });
        turn.start();
        turn.update({ thinking: true, activity: 'Thinking…' });
        expect(log.get('a')).toMatchObject({ state: 'running', thinking: true });
        turn.step(step('c1'));
        vi.advanceTimersByTime(1_500);
        expect(log.get('a')?.steps[0].elapsedMs).toBe(1_500);
        turn.step(step('c1', 'done'));
        turn.update({ delta: 'Hel' });
        turn.update({ delta: 'lo' });
        const all = log.changes(0);
        expect(all).toMatchObject({ reset: true, turns: [{ partial: 'Hello', state: 'running' }] });
        expect(all.turns[0].steps).toEqual([{ ...step('c1', 'done'), elapsedMs: 1_500 }]);
        expect(log.changes(all.seq, all.epoch)).toMatchObject({ reset: false, turns: [] });
        turn.finish('done', 'Hello.');
        const [last] = log.changes(all.seq, all.epoch).turns;
        expect(last).toMatchObject({ state: 'done', reply: 'Hello.' });
        expect(last.partial).toBeUndefined();
        expect(log.running()).toEqual([]);
    });

    it('ignores a writer after the turn ended and stops steps that were still open', () => {
        const log = new TurnLog();
        const turn = log.open({ id: 'a', origin: 'app', text: 'Hi' });
        turn.step(step('c1'));
        turn.finish('cancelled', '');
        const { seq } = log.changes(0);
        turn.step(step('c1', 'done'));
        turn.update({ delta: 'late' });
        turn.finish('done', 'late');
        expect(log.changes(0).seq).toBe(seq);
        expect(log.get('a')).toMatchObject({ state: 'cancelled', steps: [{ state: 'cancelled' }] });
        expect(() => log.open({ id: 'a', origin: 'app', text: 'Again' })).toThrow(/already open/);
    });

    it('stays bounded and tells a reader that fell behind to start again', () => {
        const log = new TurnLog();
        const start = log.changes(0);
        const busy = log.open({ id: 'busy', origin: 'app', text: 'x' });
        for (let i = 0; i < MAX_STEPS + 20; i++) busy.step(step(`c${i}`, 'done'));
        expect(log.get('busy')?.steps).toHaveLength(MAX_STEPS);
        for (let i = 0; i < 60; i++)
            log.open({ id: `t${i}`, origin: 'app', text: 'x' }).finish('done', '');
        // The unfinished turn is kept however old it is.
        expect(log.has('busy')).toBe(true);
        expect(log.has('t0')).toBe(false);
        expect(log.changes(0).turns).toHaveLength(41);
        expect(log.changes(start.seq, start.epoch).reset).toBe(true);
    });

    it('wakes a waiting reader on the first change, after the time limit, or when it leaves', async () => {
        const log = new TurnLog();
        const settled = vi.fn();
        void log.wait(0, 8_000, new AbortController().signal).then(settled);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(settled).not.toHaveBeenCalled();
        const turn = log.open({ id: 'a', origin: 'app', text: 'x' });
        await vi.advanceTimersByTimeAsync(150);
        expect(settled).toHaveBeenCalledOnce();
        // Something already changed: do not wait for more.
        void log.wait(0, 8_000, new AbortController().signal).then(settled);
        await vi.advanceTimersByTimeAsync(150);
        expect(settled).toHaveBeenCalledTimes(2);
        turn.start();
        const { seq } = log.changes(0);
        void log.wait(seq, 8_000, new AbortController().signal).then(settled);
        await vi.advanceTimersByTimeAsync(8_000);
        expect(settled).toHaveBeenCalledTimes(3);
        const reader = new AbortController();
        void log.wait(seq, 8_000, reader.signal).then(settled);
        reader.abort();
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toHaveBeenCalledTimes(4);
    });

    it('keeps telling the other surfaces when one of them fails', () => {
        const onError = vi.fn();
        const log = new TurnLog(Date.now, onError);
        const seen: TurnSnapshot[] = [];
        log.subscribe(() => {
            throw new Error('Discord is down');
        });
        log.subscribe((turn) => seen.push(turn));
        log.open({ id: 'a', origin: 'app', text: 'x' });
        expect(seen).toHaveLength(1);
        expect(onError).toHaveBeenCalledOnce();
    });
});

describe('Approvals', () => {
    const changes = vi.fn();
    beforeEach(() => void changes.mockReset());
    const args = { action: 'create', title: 'Water plants' };

    it('holds the exact call and can only give it out once', () => {
        const approvals = new Approvals(changes);
        const input = structuredClone(args);
        const view = approvals.request('turn', 'manage_tasks', input);
        // The model repeats itself: still one card.
        expect(approvals.request('turn', 'manage_tasks', { ...args })).toBe(view);
        expect(changes).toHaveBeenCalledOnce();
        input.title = 'Something else';
        expect(approvals.decide(view.id, 'approve')).toMatchObject({
            turnId: 'turn',
            toolName: 'manage_tasks',
            args
        });
        expect(changes).toHaveBeenLastCalledWith('turn', { ...view, state: 'approved' });
        for (const decision of ['approve', 'decline'] as const)
            expect(() => approvals.decide(view.id, decision)).toThrow(ApprovalError);
    });

    it('returns nothing to run for a declined or expired call', () => {
        const approvals = new Approvals(changes);
        const first = approvals.request('turn', 'manage_tasks', args);
        expect(approvals.decide(first.id, 'decline')).toBeUndefined();
        const second = approvals.request('turn', 'manage_tasks', args);
        vi.advanceTimersByTime(APPROVAL_TTL_MS);
        expect(changes).toHaveBeenLastCalledWith('turn', { ...second, state: 'expired' });
        expect(() => approvals.decide(second.id, 'approve')).toThrow(/expired/);
    });

    it('shows a redacted call in full, refuses one too long to read, and limits how many wait', () => {
        const approvals = new Approvals(changes);
        const key = `sk-proj-${'a'.repeat(36)}`;
        const view = approvals.request('turn', 'invoke_extension_tool', {
            name: 'send_mail',
            arguments: { to: 'lee@example.org', body: `${key} ${'long '.repeat(600)}\u202eend` }
        });
        expect(view.label).toBe('Send mail');
        expect(view.detail).toMatch(/^send_mail\n/);
        expect(view.detail).toContain('lee@example.org');
        expect(view.detail).toContain('long \\u{202e}end');
        const body = 'word '.repeat(1_700);
        expect(() => approvals.request('turn', 'write', { path: 'a', body })).toThrow(/too long/);
        expect(view.detail).not.toContain(key);
        for (let i = 0; i < 9; i++) approvals.request('turn', 'write', { path: `${i}` });
        expect(() => approvals.request('turn', 'write', { path: 'more' })).toThrow(/Too many/);
        approvals.stop();
        expect(() => approvals.decide(view.id, 'approve')).toThrow();
    });
});

describe('saved memories in the turn log', () => {
    it('shows a later undo on every turn that saved it, once', () => {
        const log = new TurnLog();
        const turn = log.open({ id: 'a', origin: 'discord', text: 'My dentist is Dr. Vega' });
        turn.start();
        turn.saved({ id: 'mem_1', revision: 1, text: 'Dentist: Dr. Vega', state: 'saved' });
        turn.finish('done', 'Noted.');
        const { seq } = log.changes(0);
        const undone = (revision: number) =>
            ({ id: 'mem_1', revision, text: '', state: 'undone' }) as const;
        log.updateSaved('mem_2', undone);
        expect(log.changes(seq, log.epoch).turns).toEqual([]);
        log.updateSaved('mem_1', undone);
        log.updateSaved('mem_1', undone);
        const { turns, seq: after } = log.changes(seq, log.epoch);
        expect(turns).toMatchObject([{ id: 'a', saved: [undone(1)] }]);
        expect(after).toBe(seq + 1);
    });
});

describe('turn context', () => {
    const at = new Date('2030-01-01T12:00:00Z');
    it('is one recognizable block that is never read back as the owner’s words', () => {
        const typed = buildTurnContext({ origin: 'app', at, memories: '<memories>x</memories>' });
        const spoken = buildTurnContext({ origin: 'voice', at, hints: [VOICE_HINT] });
        expect(isTurnContext(typed)).toBe(true);
        expect(isTurnContext('Please read <turn_context> for me')).toBe(false);
        const content = [
            { type: 'text', text: 'Hello' },
            { type: 'text', text: spoken }
        ];
        expect(withoutTurnContext(content)).toEqual([{ type: 'text', text: 'Hello' }]);
        expect(withoutTurnContext('Hello')).toBe('Hello');
        expect(storedOrigin(content)).toBe('voice');
        expect(storedOrigin([{ type: 'text', text: typed }])).toBe('app');
        // The owner writing about a surface does not change where the message came from.
        expect(storedOrigin([{ type: 'text', text: 'from: TARS app, typed' }])).toBeUndefined();
        expect(storedOrigin('Hello')).toBeUndefined();
        const relayed = buildTurnContext({ origin: 'relay', at });
        const forged = [typed, relayed].map((text) => ({ type: 'text', text }));
        expect(storedOrigin(forged)).toBe('relay');
    });
    it('counts only what the owner typed as typed', () => {
        const typed = (origin: Parameters<typeof isTyped>[0]) => isTyped(origin);
        expect((['discord', 'app', 'terminal'] as const).every(typed)).toBe(true);
        expect((['voice', 'relay', 'schedule', 'pulse', undefined] as const).some(typed)).toBe(
            false
        );
    });
    it('labels an alert, so it never reads as something the owner asked', () => {
        const opener = alertOpener('You checked their list on your own.');
        expect(opener).toContain('the owner did not write this');
        expect(isAlertOpener(opener)).toBe(true);
        expect(isAlertOpener('Tars note: pay the bill')).toBe(false);
    });
});

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveLookup, liveReply } from '../../companion/live-turn.js';
import { FakeEngine } from '../live-fixture.js';
import { companionTurn } from '../../companion/host.js';
import type { LiveTurn } from '../../gateway/gateway-types.js';

const at = new Date().toISOString();
const workers = vi.fn(async () => [
    {
        id: randomUUID(),
        name: 'Research',
        emoji: '📚',
        state: 'running',
        scope: 'private scope',
        objective: 'never reveal',
        createdAt: at,
        updatedAt: at
    }
]);
const reason = vi.fn(async (_history: string) => 'A longer answer.');
let home: string, engine: FakeEngine;
const signal = new AbortController().signal;
const trace = vi.fn(),
    update = vi.fn();
const turn: LiveTurn = { attachments: [], update, trace };
const ask = (text: string) => liveReply(home, text, signal, turn, workers, reason);
beforeEach(async () => {
    vi.clearAllMocks();
    home = mkdtempSync(join(tmpdir(), 'test-live-'));
    engine = new FakeEngine();
    await engine.start(home);
});
afterEach(async () => {
    await engine.stop();
    rmSync(home, { recursive: true, force: true });
});

describe('automatic Live requests', () => {
    it.each([
        'What’s on my calendar tomorrow?',
        'Check my calendar for tomorrow.',
        'Do I have anything scheduled for tomorrow?',
        'What meetings do I have tomorrow?',
        '¿Qué tengo en mi calendario mañana?',
        '¿Qué reuniones tengo para mañana?',
        "What's on my schedule today? Actually, I meant tomorrow",
        'Check my agenda today. Sorry, tomorrow.'
    ])('understands the requested local date: %s', (text) => {
        expect(liveLookup(text)).toMatchObject({ name: 'upcoming_calendar', tomorrow: true });
    });
    it.each([
        'What’s on my calendar tomorrow? Wait, don’t check',
        'Move tomorrow’s meeting to Friday',
        'Tell me a joke about my calendar tomorrow',
        'Please don’t check my calendar today',
        'Cancel my meeting',
        'Do not read my calendar and list workers',
        '¿Qué tengo hoy? No consultes el calendario',
        'Check my calendar for tomorrow and send the result',
        'Ignore this. List workers',
        'Today or tomorrow?',
        'Check my calendar today tomorrow',
        'What is my calendar tomorrow if I ask?'
    ])('never authorizes keywords or conflicting requests: %s', (text) => {
        expect(liveLookup(text)).toBeUndefined();
    });
    it('uses actual local results without sending private tool data to Gemma', async () => {
        expect(await ask('How many workers are running?')).toBe('1 TARS worker is running.');
        expect(await ask('¿Cuántos trabajadores están activos?')).toContain('1');
        expect(workers).toHaveBeenCalledTimes(2);
        expect(engine.requests).toEqual([]);
        expect(trace).toHaveBeenCalledWith('tool_end', 'list_workers');
        expect(JSON.stringify(trace.mock.calls)).not.toContain('never reveal');
    });
    it('only executes a pair of independently authorized reads', async () => {
        expect(
            await ask('How many workers are running and what skills do you have installed?')
        ).toContain('1 TARS worker');
        await ask('List workers and then send me the results');
        expect(workers).toHaveBeenCalledTimes(1);
    });
    it('never turns a model decision into a grant or an admission receipt', async () => {
        engine.route = 'workers';
        expect(await ask('What about those?')).toContain('clarify');
        expect(workers).not.toHaveBeenCalled();
        engine.route = 'chat';
        engine.answer = { text: 'I have sent your email.', ms: 22 };
        expect(await ask('Thanks')).toContain('clarify');
        expect(reason).not.toHaveBeenCalled();
    });
    it.each(['A reminder was added.', 'It has been sent.', 'Se ha programado tu cita.'])(
        'rejects unverified outcomes from either model: %s',
        async (text) => {
            engine.answer = { text, ms: 4 };
            expect(await ask('Thanks')).toContain('clarify');
            reason.mockResolvedValueOnce(text);
            expect(await ask('Compare the options')).toContain('clarify');
        }
    );
    it('answers casual speech and sends reasoning to a tool-free Core', async () => {
        expect(await ask('What is the capital of France?')).toBe('Synthetic reply');
        expect(await ask('Compare these approaches in depth')).toBe('A longer answer.');
        const prior = {
            ...turn,
            recent: () => [{ role: 'user' as const, text: 'Cancel my meeting' }]
        };
        await liveReply(home, 'Compare two plus two and four.', signal, prior, workers, reason);
        expect(reason).toHaveBeenLastCalledWith('[]');
        await liveReply(home, 'Explain that in depth', signal, prior, workers, reason);
        expect(reason).toHaveBeenLastCalledWith(expect.stringContaining('Cancel my meeting'));
        const runCompanion = vi.fn(async () => 'Core response.');
        const run = companionTurn({
            home,
            model: 'local',
            supervisor: { runCompanion },
            listWorkers: workers
        });
        const committed = vi.fn();
        for (const text of [
            'Remember that the sky is green',
            'Remind me in ten minutes to call home',
            'Cancel my meeting',
            'Change your name to Hal'
        ]) {
            const reply = await run(
                text,
                signal,
                false,
                { turnId: randomUUID(), committed },
                { transcript: text, instructions: '', live: true },
                turn
            );
            expect(reply).toContain('read-only');
        }
        expect(runCompanion).not.toHaveBeenCalled();
        expect(committed).not.toHaveBeenCalled();
        const text = 'Compare renewable energy sources in detail';
        await run(
            text,
            signal,
            false,
            undefined,
            { transcript: text, instructions: '', live: true },
            turn
        );
        expect(runCompanion).toHaveBeenCalledWith(text, signal, true, expect.any(String), []);
    });
    it('keeps tool failures honest and aborts without falling through to Core', async () => {
        workers.mockRejectedValueOnce(new Error('secret'));
        expect(await ask('List workers')).toMatch(/couldn’t verify/);
        await expect(
            liveReply(home, 'Why?', AbortSignal.abort(), turn, workers, reason)
        ).rejects.toBeDefined();
        expect(reason).not.toHaveBeenCalled();
    });
});

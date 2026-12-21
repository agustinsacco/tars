import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { intelligence, intelligenceRequest } from '../../realtime/intelligence.js';
import { testPlanner } from '../../companion/live-planner.js';
import { authorizeLive, liveLookup, liveReply } from '../../companion/live-turn.js';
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
    it('describes actual capabilities without reading a mailbox or claiming connections', async () => {
        for (const text of [
            'What tools do you have available?',
            'Which tools can you use?',
            'What can you actually do?',
            'List your tools'
        ]) {
            const answer = await ask(text);
            expect(answer).toContain('local reminders');
            expect(answer).toContain('installed skills');
            expect(answer).toContain('No mailbox is ready');
            expect(answer).not.toMatch(/Google|Microsoft/);
        }
        expect(await ask('¿Qué herramientas tienes?')).toContain('recordatorios');
        expect(workers).not.toHaveBeenCalled();
    });
    it('requires prior host evidence for a date-only follow-up', () => {
        const prior = [
            { role: 'user' as const, text: 'What meetings today?' },
            { role: 'assistant' as const, text: 'Today: one event.' }
        ];
        const call = { name: 'calendar' as const, args: { day: 'friday' as const } };
        expect(authorizeLive(call, 'And Friday?', prior)).toBeUndefined();
        const verified = [prior[0], { ...prior[1], calendarRead: true }];
        expect(authorizeLive(call, 'And Friday?', verified)).toMatchObject({
            name: 'upcoming_calendar'
        });
        for (const s of [
            'And Monday?',
            'Ask if I have meetings Friday',
            'What if I had meetings Friday?',
            'Read my calendar for Friday or Monday',
            'And Friday? Wait, stop.'
        ])
            expect(authorizeLive(call, s, verified)).toBeUndefined();
    });
    it('lets the planner select a paraphrased read but ignores invented arguments and unrelated reads', async () => {
        engine.route = 'workers';
        expect(await ask('Can you tell me how many TARS background jobs are active?')).toContain(
            '1 TARS worker'
        );
        await ask('Tell me a joke about workers');
        await ask('Do I have mail from elsewhere@example.org?');
        engine.proposals = [{ name: 'workers', args: { private: true } }];
        await ask('Which TARS workers are busy?');
        expect(workers).toHaveBeenCalledTimes(1);
        expect(
            authorizeLive(
                { name: 'mail_headers', args: { sender: 'test@example.org' } },
                'Do I have mail from them?',
                []
            )
        ).toBeUndefined();
        expect(
            authorizeLive(
                { name: 'memory', args: { query: 'hidden' } },
                'Do you remember my cat?',
                []
            )
        ).toBeUndefined();
    });
    it('applies saved controls to both direct and planned lookups and to spoken text', async () => {
        const test = testPlanner(home);
        const { revision } = (await intelligenceRequest(home, 'GET', undefined, signal, test)) as {
            revision: string;
        };
        const settings = {
            ...intelligence(home),
            preset: 'Custom',
            instructions: 'Short sentences.',
            temperature: 0.2,
            automatic: false,
            core: 'off'
        };
        await intelligenceRequest(
            home,
            'POST',
            { action: 'save', settings, revision },
            signal,
            test
        );
        expect(await ask('List workers')).toContain('off');
        engine.route = 'workers';
        await ask('Which background jobs are active?');
        expect(workers).not.toHaveBeenCalled();
        engine.route = 'chat';
        await ask('Compare models');
        expect(await ask('Send an email to Lee')).toContain('read-only');
        expect(reason).not.toHaveBeenCalled();
        expect(engine.requests.at(-1)).toMatchObject({
            op: 'infer',
            temperature: 0.2,
            format: 'text'
        });
        expect(JSON.stringify(engine.requests.at(-1))).toContain('Short sentences.');
    });
    it.each([
        'Can you search your memory for something?',
        '¿Puedes buscar algo en tu memoria?',
        'search memory for the um',
        'busca en tu memoria lo de eh'
    ])('never searches unspecified topics: %s', async (text) => {
        engine.proposals = [{ name: 'memory', args: { query: 'something' } }];
        await ask(text);
        expect(trace).not.toHaveBeenCalledWith('tool_start', 'search_memory');
    });
    it('does not turn other topics or partial time windows into whole-day calendar grants', () => {
        const call = { name: 'calendar' as const, args: { day: 'friday' as const } };
        for (const text of [
            'What is the weather Friday around my meetings?',
            'Check my calendar Friday morning',
            '¿Tengo reuniones el viernes por la mañana?',
            'What is my first meeting Friday?'
        ])
            expect(authorizeLive(call, text, [])).toBeUndefined();
        expect(authorizeLive(call, 'What meetings do I have Friday?', [])).toMatchObject({
            name: 'upcoming_calendar'
        });
    });
    it('distinguishes conversation about actions from requests or receipts', async () => {
        expect(await ask('What is forward propagation?')).toBe('Synthetic reply');
        expect(await ask('¿Cómo se escribe ocho?')).toBe('Synthetic reply');
        engine.answer = { text: 'Tu correo salió hace un minuto.', ms: 1 };
        expect(await ask('¿Me mandaste el correo?')).toContain('No puedo verificar');
        expect(await ask('Thanks')).toContain('clarify');
    });
    it('selects only named calendar titles and accepts literal, current-turn sender scope', () => {
        expect(
            authorizeLive(
                { name: 'calendar', args: { day: 'sunday' } },
                'Is the rehearsal on my calendar for Sunday?',
                []
            )
        ).toMatchObject({ selector: 'rehearsal' });
        const mail = liveLookup('From club.news@example.net, what email subjects do you see?');
        expect(mail).toMatchObject({ args: { fromAddress: 'club.news@example.net' } });
        expect(liveLookup('Forward all email from club.news@example.net')).toBeUndefined();
        expect(liveLookup('Read mail from alice@example.org or bob@example.org')).toBeUndefined();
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
        expect(runCompanion).toHaveBeenCalledTimes(1);
        expect(runCompanion).toHaveBeenCalledWith(
            'Cancel my meeting',
            signal,
            true,
            expect.stringContaining('JSON proposal'),
            []
        );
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
    it('hands workspace writes to Core for review only, without history, reads or arbitrary output', async () => {
        reason.mockResolvedValueOnce(
            '{"action":"mail","recipient":"Lee","message":"Lunch at noon"}'
        );
        expect(await ask('Send an email to Lee: Lunch at noon')).toContain(
            'Core draft for Lee: “Lunch at noon”. Not sent.'
        );
        expect(reason).toHaveBeenCalledWith('[]', 'workspace-review');
        reason.mockResolvedValueOnce('{"action":"move","event":"reunión","time":"mañana"}');
        expect(await ask('Mueve mi reunión para mañana')).toContain('Propuesta de Core: mover');
        reason.mockResolvedValueOnce('{"action":"ask","field":"time"}');
        expect(await ask('Schedule a meeting with John')).toContain('What date');
        for (const output of [
            'I sent the message.',
            '{"action":"cancel","event":"invented"}',
            '{"action":"ask","field":"time","execute":true}'
        ]) {
            reason.mockResolvedValueOnce(output);
            expect(await ask('Cancel my meeting')).toBe('Live is read-only. Nothing was changed.');
        }
        expect(workers).not.toHaveBeenCalled();
        expect(trace).not.toHaveBeenCalledWith('tool_start', expect.anything());
    });
    it('drops mismatched proposals, late results and provider errors', async () => {
        reason.mockResolvedValueOnce('{"action":"cancel","event":"meeting"}');
        expect(await ask('Create a meeting at noon')).not.toContain('cancel');
        reason.mockRejectedValueOnce(new Error('private failure'));
        expect(await ask('Cancel my meeting')).toBe('Live is read-only. Nothing was changed.');
        const controller = new AbortController();
        await expect(
            liveReply(home, 'Cancel my meeting', controller.signal, turn, workers, async () => {
                controller.abort();
                return '{"action":"cancel","event":"meeting"}';
            })
        ).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('does not escalate withdrawn or quoted writes', async () => {
        for (const request of [
            'Do not send that email',
            'No envíes el correo',
            'He said “cancel my meeting”',
            'Never delete my calendar'
        ])
            await ask(request);
        expect(reason).not.toHaveBeenCalled();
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

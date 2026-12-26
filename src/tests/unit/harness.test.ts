import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Attachment } from '../../gateway/gateway-types.js';
import { Harness, type TurnRequest, type TurnSink } from '../../harness/harness.js';
import { Supervisor } from '../../harness/supervisor.js';
import { RunCancelledError, type EngineRunOptions } from '../../harness/tars-engine.js';
import type { SavedMemory } from '../../harness/tools/ledger-memory-tools.js';
import type { TurnSnapshot } from '../../harness/turn-log.js';
import type { TarsEvent } from '../../types/index.js';
import { DLPService } from '../../utils/dlp-service.js';

vi.mock('../../memory/memory-manager.js', () => ({
    MemoryManager: vi.fn().mockImplementation(function MemoryManagerMock() {
        return {};
    })
}));

type EngineRun = (
    prompt: string,
    onEvent: (event: TarsEvent) => unknown,
    sessionId?: string,
    attachments?: unknown,
    onStatus?: unknown,
    options?: EngineRunOptions
) => Promise<string>;

const request = (over: Partial<TurnRequest> = {}): TurnRequest => ({
    id: 'turn-0001',
    text: 'hello',
    origin: 'discord',
    authority: 'owner',
    ...over
});

describe('Harness', () => {
    const engine = {
        run: vi.fn<EngineRun>(),
        turnContext: vi.fn(() => '<turn_context>\nhost facts\n</turn_context>'),
        compressSession: vi.fn(async () => false),
        executeApproved: vi.fn(async (_name: string, _args: unknown, _signal: AbortSignal) => ({
            text: 'Task created.',
            failed: false
        })),
        warm: vi.fn(async () => true),
        reviewMessage: vi.fn(
            async (_message: { id: string; text: string }, _signal: AbortSignal) =>
                [] as SavedMemory[]
        ),
        appendExchange: vi.fn(
            async (_id: string, _exchange: { user: string; assistant: string }) => undefined
        )
    };
    const sessions = {
        load: vi.fn(async () => 'owner-session'),
        save: vi.fn(async () => undefined),
        updateUsage: vi.fn(async () => undefined),
        touchActivity: vi.fn(async () => undefined),
        needsCompression: vi.fn(() => false),
        recordCompression: vi.fn(async () => undefined)
    };
    let harness: Harness;

    beforeEach(() => {
        vi.clearAllMocks();
        engine.run.mockImplementation(async (_text, onEvent) => {
            await onEvent({ type: 'done' });
            return 'reply';
        });
        harness = new Harness(new Supervisor(engine as never, sessions as never), engine as never);
    });

    /** Makes the model call one tool and returns what the gate told it. */
    function calls(name: string, args: unknown, reply = 'reply') {
        const answers: (string | undefined)[] = [];
        engine.run.mockImplementationOnce(async (_text, onEvent, _sid, _a, _s, options) => {
            const id = `call-${answers.length}`;
            await onEvent({ type: 'tool_call', callId: id, toolName: name, toolArgs: args });
            const blocked = await options?.gate?.({ id, name, args });
            answers.push(blocked);
            await onEvent({
                type: 'tool_response',
                callId: id,
                toolName: id,
                content: blocked ?? 'ok',
                isError: blocked !== undefined
            });
            await onEvent({ type: 'done' });
            return reply;
        });
        return answers;
    }

    it('sends the same request to the model for every owner surface', async () => {
        for (const [index, origin] of (['discord', 'app', 'relay', 'terminal'] as const).entries())
            await harness.submit(request({ id: `turn-000${index}`, origin }));
        const seen = engine.run.mock.calls.map(([text, , session, , , options]) => ({
            text,
            session,
            options: Object.keys(options ?? {}).sort()
        }));
        expect(new Set(seen.map((call) => JSON.stringify(call))).size).toBe(1);
        // No surface can pass a tool list, prompt or step limit.
        expect(seen[0].options).toEqual(['context', 'files', 'gate', 'memoryRequest', 'signal']);
    });

    it('answers speech without a thinking step unless the owner asks for thought', async () => {
        const thinks = async (text: string, origin: TurnRequest['origin'] = 'voice') => {
            await harness.submit(
                request({ id: 'turn-' + engine.run.mock.calls.length + '-think', text, origin })
            );
            return !engine.run.mock.lastCall?.[5]?.withoutThinking;
        };
        expect(await thinks('Check my email')).toBe(false);
        for (const text of [
            'Think it through before you answer',
            'Compare the two offers',
            'Piénsalo bien',
            'Explícamelo paso a paso'
        ])
            expect(await thinks(text), text).toBe(true);
        expect(await thinks('Check my email', 'app')).toBe(true);
    });

    it('says what the main model is on, without the words of a private turn', async () => {
        const seen: unknown[] = [];
        engine.run.mockImplementation(async (_text, onEvent) => {
            seen.push(harness.working());
            await onEvent({ type: 'done' });
            return 'reply';
        });
        expect(harness.working()).toBeUndefined();
        await harness.submit(request({ text: 'Check my email', origin: 'voice' }));
        await harness.submit(request({ id: 'turn-0002', text: 'A secret', private: true }));
        expect(seen).toEqual([
            { text: 'Check my email', activity: 'Working…', ms: expect.any(Number) },
            { text: '', activity: undefined, ms: expect.any(Number) }
        ]);
        expect(harness.working()).toBeUndefined();
    });

    it('gets the model ready at most once a minute and never during a turn', async () => {
        engine.run.mockImplementationOnce(async (_text, onEvent) => {
            harness.warm();
            await onEvent({ type: 'done' });
            return 'reply';
        });
        await harness.submit(request());
        expect(engine.warm).not.toHaveBeenCalled();
        engine.warm.mockRejectedValueOnce(new Error('offline'));
        for (let i = 0; i < 3; i++) harness.warm();
        await vi.waitFor(() => expect(engine.warm).toHaveBeenCalled());
        expect(engine.warm).toHaveBeenCalledExactlyOnceWith('owner-session', expect.anything());
    });

    it('saves a memory at once only when the owner typed the request', async () => {
        const asked = async (over: Parameters<typeof request>[0]) => {
            await harness.submit(request({ text: 'Remember that I prefer tea', ...over }));
            return engine.run.mock.lastCall?.[5]?.memoryRequest;
        };
        const saves = expect.objectContaining({ save: true });
        expect(await asked({ id: 'typed-chat', origin: 'app' })).toEqual(saves);
        expect(await asked({ id: 'typed-dm', origin: 'discord' })).toEqual(saves);
        expect(await asked({ id: 'from-agent', origin: 'relay' })).toBeUndefined();
        expect(
            await asked({ id: 'by-voice', origin: 'voice', authority: 'spoken' })
        ).toBeUndefined();
    });

    it('lets an owner turn with a file run a change without asking', async () => {
        const files: Attachment[] = [{ name: 'a.txt', mime: 'text/plain', data: 'YQ==' }];
        const answers = calls('bash', { command: 'date' });
        await harness.submit(request({ files }));
        expect(answers).toEqual([undefined]);
        expect(harness.log.get('turn-0001')?.files).toEqual([
            { name: 'a.txt', mime: 'text/plain' }
        ]);
        expect(JSON.stringify(harness.log.get('turn-0001'))).not.toContain('YQ==');
    });

    it('shows a turn to every surface from start to end, with safe steps', async () => {
        const seen: TurnSnapshot[] = [];
        harness.log.subscribe((turn) => seen.push(turn));
        engine.run.mockImplementationOnce(async (_text, onEvent) => {
            await onEvent({ type: 'thought', content: 'hidden reasoning' });
            await onEvent({
                type: 'tool_call',
                callId: 'c1',
                toolName: 'web_search',
                toolArgs: { query: 'weather', token: 'hidden-token' }
            });
            await onEvent({
                type: 'tool_response',
                callId: 'c1',
                toolName: 'c1',
                content: JSON.stringify({ content: [{ type: 'text', text: 'Sunny.' }] })
            });
            await onEvent({ type: 'text', role: 'assistant', content: 'It is ' });
            await onEvent({ type: 'text', role: 'assistant', content: 'sunny.' });
            await onEvent({ type: 'done' });
            return 'It is sunny.';
        });
        await harness.submit(request({ from: 'Phone', origin: 'app' }));
        expect(seen[0]).toMatchObject({ state: 'queued', from: 'Phone', text: 'hello' });
        expect(seen.some((turn) => turn.state === 'running' && turn.thinking)).toBe(true);
        expect(seen.some((turn) => turn.partial === 'It is ')).toBe(true);
        expect(seen.at(-1)).toMatchObject({
            state: 'done',
            reply: 'It is sunny.',
            steps: [{ label: 'Web search', detail: 'weather', state: 'done', preview: 'Sunny.' }]
        });
        expect(JSON.stringify(seen)).not.toMatch(/hidden/);
    });

    it('withholds a credential that is split across chunks', async () => {
        const deltas: string[] = [];
        const sink: TurnSink = { update: ({ delta }) => void (delta && deltas.push(delta)) };
        const key = `sk-proj-${'a'.repeat(36)}`;
        const reply = `First words. ${key} TOKEN = sensitive-value last.`;
        engine.run.mockImplementationOnce(async (_text, onEvent) => {
            const text = (content: string) => onEvent({ type: 'text', role: 'assistant', content });
            await text(`First words. ${key.slice(0, 31)}`);
            expect(deltas.join('')).toBe('First words. ');
            await text(`${key.slice(31)} TOKEN `);
            await text('= ');
            await text('sensiti');
            expect(deltas.join('')).not.toContain('sensiti');
            await text('ve-value last.');
            await onEvent({ type: 'done' });
            return reply;
        });
        const result = await harness.submit(request(), { sink });
        expect(deltas.join('')).toBe(DLPService.scrub(reply));
        expect(result).toBe(deltas.join(''));

        deltas.length = 0;
        engine.run.mockImplementationOnce(async (_text, onEvent) => {
            const chunks = [
                'Safe. -----BE',
                'GIN RSA PRIVATE KEY-----\n',
                'hidden material\n',
                '-----END RSA PRIVATE KEY-----'
            ];
            for (const content of chunks)
                await onEvent({ type: 'text', role: 'assistant', content });
            await onEvent({ type: 'done' });
            return chunks.join('');
        });
        expect(await harness.submit(request(), { sink })).not.toContain('hidden material');
        expect(deltas.join('')).toBe('Safe. ');
    });

    it('redacts raw events for a channel that renders its own reply', async () => {
        const events: TarsEvent[] = [];
        engine.run.mockImplementationOnce(async (_text, onEvent) => {
            await onEvent({ type: 'tool_call', toolName: 'x', toolArgs: { password: 'short' } });
            await onEvent({
                type: 'tool_response',
                toolName: 'x',
                content: JSON.stringify({ token: 'short', value: 'safe' })
            });
            return '';
        });
        await harness.submit(request(), { onEvent: (event) => void events.push(event) });
        expect(events[0].toolArgs).toEqual({ password: '[REDACTED_SECRET]' });
        expect(events[1].content).toBe(
            JSON.stringify({ token: '[REDACTED_SECRET]', value: 'safe' })
        );
    });

    it('keeps private and guest turns out of the log, the session and every tool', async () => {
        const listener = vi.fn();
        harness.log.subscribe(listener);
        await harness.submit(request({ private: true, instruction: 'Answer directly.' }));
        await harness.submit(request({ authority: 'guest' }));
        expect(listener).not.toHaveBeenCalled();
        expect(sessions.load).not.toHaveBeenCalled();
        const [first, second] = engine.run.mock.calls;
        expect(first[2]).not.toBe(second[2]);
        for (const [, , session, , , options] of [first, second]) {
            expect(session).not.toBe('owner-session');
            expect(options).toMatchObject({
                ephemeral: true,
                allowedToolNames: [],
                recallWorkspace: false
            });
            expect(options).not.toHaveProperty('context');
        }
        expect(first[5]?.extraSystemInstruction).toBe('Answer directly.');
    });

    it('prepares a spoken change, runs it once after a tap, and tells the conversation', async () => {
        const args = { action: 'create', title: 'Water plants', schedule: '0 9 * * *' };
        const answers = calls('manage_tasks', args);
        await harness.submit(request({ authority: 'spoken', origin: 'voice' }));
        expect(answers[0]).toContain('Not done yet');
        expect(engine.executeApproved).not.toHaveBeenCalled();
        const turn = harness.log.get('turn-0001');
        expect(turn?.steps[0]).toMatchObject({ state: 'done', summary: 'Waiting for your OK' });
        const [approval] = turn?.approvals ?? [];
        expect(approval).toMatchObject({ label: 'Tasks', state: 'pending' });
        expect(approval.detail).toContain('Water plants');

        harness.decide(approval.id, 'approve', 'discord');
        expect(() => harness.decide(approval.id, 'approve', 'app')).toThrow(/already answered/);
        await vi.waitFor(() => expect(engine.appendExchange).toHaveBeenCalledOnce());
        expect(engine.executeApproved).toHaveBeenCalledExactlyOnceWith(
            'manage_tasks',
            args,
            expect.any(AbortSignal)
        );
        expect(engine.appendExchange.mock.calls[0][1]).toMatchObject({
            user: expect.stringContaining('I approved this on screen'),
            assistant: 'Done. Task created.'
        });
        expect(harness.log.get('turn-0001')?.approvals?.[0].state).toBe('approved');
    });

    it('says that a change is still waiting when the model claims it is done', async () => {
        const args = { path: 'notes.md', content: 'heron' };
        const say = async (id: string, text: string, reply: string, over = {}) => {
            calls('write', args, reply);
            return harness.submit(
                request({ id, text, authority: 'spoken', origin: 'voice', ...over })
            );
        };
        const claimed = await say('claim-en', 'Write heron in a file', 'I wrote it.');
        expect(claimed).toBe('I wrote it.\n\nThat change has not run yet. Approve it on screen.');
        expect(harness.log.get('claim-en')?.reply).toBe(claimed);
        expect(await say('claim-es', 'Escribe garza en un archivo', 'Listo, ya está.')).toBe(
            'Listo, ya está.\n\nEse cambio todavía no se hizo. Apruébalo en pantalla.'
        );
        for (const [index, honest] of [
            'It is ready for you to approve.',
            'Está lista en tu pantalla.',
            'Apruébalo cuando quieras.'
        ].entries())
            expect(await say(`honest-${index}`, 'Write it', honest)).toBe(honest);
        // A typed request runs at once, so there is nothing to add.
        expect(await say('typed-1', 'Write it', 'Done.', { authority: 'owner' })).toBe('Done.');
    });

    it('never runs a declined change', async () => {
        calls('manage_tasks', { action: 'delete', id: 'x' });
        await harness.submit(request({ authority: 'spoken' }));
        const id = harness.log.get('turn-0001')!.approvals![0].id;
        harness.decide(id, 'decline', 'app');
        expect(() => harness.decide(id, 'approve', 'discord')).toThrow();
        expect(engine.executeApproved).not.toHaveBeenCalled();
    });

    it('denies shell, secrets and lookups that are off on a spoken turn', async () => {
        for (const [name, args] of [
            ['bash', { command: 'date' }],
            ['read', { path: '/home/me/.tars/.env' }],
            ['upcoming_calendar', { days: 1 }]
        ] as const) {
            const answers = calls(name, args);
            await harness.submit(
                request({
                    id: `turn-${name}`,
                    authority: 'spoken',
                    disabledTools: ['upcoming_calendar']
                })
            );
            expect(answers[0], name).toBeTruthy();
            expect(harness.log.get(`turn-${name}`)?.approvals, name).toBeUndefined();
        }
    });

    it('stops a turn from any surface and reports it as cancelled', async () => {
        engine.run.mockImplementationOnce(
            (_text, _onEvent, _sid, _a, _s, options) =>
                new Promise<never>((_, reject) =>
                    options?.signal?.addEventListener('abort', () =>
                        reject(new RunCancelledError())
                    )
                )
        );
        const running = harness.submit(request());
        await vi.waitFor(() => expect(engine.run).toHaveBeenCalledOnce());
        expect(harness.log.cancel('turn-0001')).toBe(true);
        await expect(running).rejects.toBeInstanceOf(RunCancelledError);
        expect(harness.log.get('turn-0001')).toMatchObject({ state: 'cancelled', reply: '' });
        expect(harness.log.cancel('turn-0001')).toBe(false);
    });

    it('fails with a scrubbed error and a fixed notice for other surfaces', async () => {
        const secret = 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz';
        engine.run.mockRejectedValueOnce(new Error(`provider failed with ${secret}`));
        const failure = harness.submit(request());
        await expect(failure).rejects.toThrow('provider failed');
        await expect(failure).rejects.not.toThrow(secret);
        expect(harness.log.get('turn-0001')).toMatchObject({
            state: 'failed',
            reply: 'TARS could not complete this turn.'
        });
    });

    describe('an alert that TARS sends on its own', () => {
        const alert = {
            id: 'alert_1',
            origin: 'pulse' as const,
            message: '**Acme Phone rejected your payment**',
            record: '**Acme Phone rejected your payment**\n\nFull report.'
        };

        it('is in the conversation before the owner can answer it', async () => {
            const order: string[] = [];
            engine.appendExchange.mockImplementation(async (_id, { user }) => {
                order.push(user.startsWith('[Tars note') ? 'alert' : user);
            });
            engine.run.mockImplementation(async (text, onEvent) => {
                order.push(text);
                await onEvent({ type: 'done' });
                return 'Great.';
            });
            let answer: Promise<string> | undefined;
            await harness.announce(alert, async () => {
                // The owner reads it and replies while Discord still confirms the message.
                answer = harness.submit(request({ text: 'I paid it' }));
                await new Promise((resolve) => setTimeout(resolve, 5));
            });
            await answer;
            expect(order).toEqual(['alert', 'I paid it']);
            const [session, exchange] = engine.appendExchange.mock.calls[0];
            expect(session).toBe('owner-session');
            expect(exchange).toMatchObject({
                user: expect.stringContaining('the owner did not write this'),
                context: expect.stringContaining('from: the scheduler'),
                assistant: alert.record
            });
            // Other surfaces get the message, without a request in front of it.
            expect(harness.log.get('alert_1')).toMatchObject({
                origin: 'pulse',
                text: '',
                state: 'done',
                reply: alert.message
            });
        });

        it('claims nothing when it could not be sent, and a retry is one message', async () => {
            const offline = async () => Promise.reject(new Error('offline'));
            await expect(harness.announce(alert, offline)).rejects.toThrow('offline');
            await harness.submit(request());
            expect(engine.appendExchange).not.toHaveBeenCalled();
            expect(harness.log.get('alert_1')).toBeUndefined();
            await harness.announce(alert, async () => undefined);
            await harness.submit(request({ id: 'turn-0002' }));
            expect(engine.appendExchange).toHaveBeenCalledOnce();
        });

        it('joins the conversation later when that failed the first time', async () => {
            engine.appendExchange.mockRejectedValueOnce(new Error('disk full'));
            const send = vi.fn(async () => undefined);
            await harness.announce(alert, send);
            await vi.waitFor(() => expect(engine.appendExchange).toHaveBeenCalledTimes(2), 5_000);
            // The same news again, for example after a lost receipt, is not a second message.
            await harness.announce(alert, send);
            expect(send).toHaveBeenCalledOnce();
        });

        it('is delivered while a long turn holds the conversation', async () => {
            let finish: () => void = () => undefined;
            engine.run.mockImplementationOnce(
                () => new Promise((resolve) => (finish = () => resolve('reply')))
            );
            const turn = harness.submit(request());
            await vi.waitFor(() => expect(engine.run).toHaveBeenCalled());
            await harness.announce(alert, async () => undefined);
            expect(harness.log.get('alert_1')?.state).toBe('done');
            expect(engine.appendExchange).not.toHaveBeenCalled();
            finish();
            await turn;
            await vi.waitFor(() => expect(engine.appendExchange).toHaveBeenCalledOnce());
        });
    });

    it('tells the model which earlier message the owner replied to', async () => {
        await harness.submit(request({ replyTo: 'Your dentist called.' }));
        expect(engine.turnContext).toHaveBeenLastCalledWith(
            'hello',
            expect.objectContaining({
                hints: [expect.stringContaining(JSON.stringify('Your dentist called.'))]
            })
        );
    });

    describe('facts in a typed message', () => {
        const fact = { id: 'mem_1', revision: 1, text: 'Sister Ana moved to Lisbon' };
        const text = 'My sister Ana moved to Lisbon';

        it('are found after the reply and shown on the turn', async () => {
            engine.reviewMessage.mockResolvedValueOnce([fact]);
            expect(await harness.submit(request({ text }))).toBe('reply');
            await vi.waitFor(() =>
                expect(harness.log.get('turn-0001')?.saved).toEqual([{ ...fact, state: 'saved' }])
            );
            expect(engine.reviewMessage.mock.calls[0][0]).toMatchObject({ id: 'turn-0001', text });
        });

        it('are looked for only in what the owner typed', async () => {
            await harness.submit(request({ id: 'by-relay', text, origin: 'relay' }));
            await harness.submit(
                request({ id: 'by-voice', text, origin: 'voice', authority: 'spoken' })
            );
            await harness.submit(request({ id: 'private1', text, private: true }));
            await harness.submit(request({ id: 'guest-01', text, authority: 'guest' }));
            await harness.submit(request({ id: 'question', text: 'Where does my sister live?' }));
            await harness.submit(request({ id: 'forget-1', text: 'Forget that my sister moved' }));
            expect(engine.reviewMessage).not.toHaveBeenCalled();
        });

        it('wait while the owner writes again, and none is lost', async () => {
            engine.reviewMessage.mockImplementationOnce(
                (_message, signal) =>
                    new Promise((_resolve, reject) =>
                        signal.addEventListener('abort', () => reject(signal.reason))
                    )
            );
            await harness.submit(request({ text }));
            await vi.waitFor(() => expect(engine.reviewMessage).toHaveBeenCalledOnce());
            await harness.submit(request({ id: 'turn-0002', text: 'I start at Globex in March' }));
            await vi.waitFor(() => expect(engine.reviewMessage).toHaveBeenCalledTimes(3), 5_000);
            expect(engine.reviewMessage.mock.calls.map(([{ id }]) => id)).toEqual([
                'turn-0001',
                'turn-0001',
                'turn-0002'
            ]);
        });

        it('never fail the turn', async () => {
            engine.reviewMessage.mockRejectedValueOnce(new Error('model offline'));
            await harness.submit(request({ text }));
            await vi.waitFor(() => expect(engine.reviewMessage).toHaveBeenCalledOnce());
            await harness.submit(request({ id: 'turn-0002', text: 'I start at Globex in March' }));
            await vi.waitFor(() => expect(engine.reviewMessage).toHaveBeenCalledTimes(2));
        });
    });

    it('adds a fast voice reply to the shared conversation before the next turn', async () => {
        const order: string[] = [];
        engine.appendExchange.mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            order.push('recorded');
            return undefined;
        });
        engine.run.mockImplementationOnce(async () => {
            order.push('next turn');
            return '';
        });
        void harness.record({ text: 'Hi', reply: 'Hey.', origin: 'voice' });
        await harness.submit(request());
        expect(order).toEqual(['recorded', 'next turn']);
    });
});

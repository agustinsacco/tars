import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Supervisor } from '../../supervisor/supervisor.js';
import { RunCancelledError } from '../../supervisor/tars-engine.js';
import type { TarsEvent } from '../../types/index.js';
import type { LiveTurn } from '../../gateway/gateway-types.js';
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
    options?: Record<string, unknown> & { signal?: AbortSignal }
) => Promise<string>;

describe('Supervisor.runCompanion', () => {
    let engine: { run: ReturnType<typeof vi.fn<EngineRun>>; [key: string]: unknown };
    let sessionManager: Record<string, ReturnType<typeof vi.fn>>;
    let supervisor: Supervisor;

    beforeEach(() => {
        engine = {
            run: vi.fn<EngineRun>(async (_prompt, onEvent) => {
                await onEvent({ type: 'done', usageStats: { inputTokens: 1, outputTokens: 1 } });
                return 'companion reply';
            }),
            compressSession: vi.fn().mockResolvedValue(false),
            refreshSystemInstruction: vi.fn()
        };
        sessionManager = {
            load: vi.fn().mockResolvedValue('owner-session'),
            save: vi.fn().mockResolvedValue(undefined),
            updateUsage: vi.fn().mockResolvedValue(undefined),
            touchActivity: vi.fn().mockResolvedValue(undefined),
            needsCompression: vi.fn().mockReturnValue(false),
            recordCompression: vi.fn().mockResolvedValue(undefined)
        };
        supervisor = new Supervisor(engine as never, sessionManager as never);
    });

    it('runs a normal turn in the shared owner session with scoped tools and instruction', async () => {
        // ARRANGE
        const calendar = { name: 'calendar_read' };

        // ACT
        const reply = await supervisor.runCompanion(
            'what is next?',
            new AbortController().signal,
            false,
            'Owner prefers short answers.',
            [calendar] as never
        );

        // ASSERT
        expect(reply).toBe('companion reply');
        expect(engine.run).toHaveBeenCalledWith(
            'what is next?',
            expect.any(Function),
            'owner-session',
            undefined,
            undefined,
            {
                signal: expect.any(AbortSignal),
                extraSystemInstruction: 'Owner prefers short answers.',
                tools: [calendar]
            }
        );
        expect(sessionManager.updateUsage).toHaveBeenCalled();
    });

    it('keeps default tools for a normal turn when no tools are supplied', async () => {
        await supervisor.runCompanion('hi', new AbortController().signal, false);

        expect(engine.run.mock.calls[0][5]).toEqual({ signal: expect.any(AbortSignal) });
    });

    it('runs a private turn ephemeral, tool-free and without recall or session writes', async () => {
        // ACT
        const reply = await supervisor.runCompanion(
            'private question',
            new AbortController().signal,
            true,
            'Style: warm.',
            [{ name: 'calendar_read' }] as never
        );

        // ASSERT
        expect(reply).toBe('companion reply');
        const [, , sessionId, , , options] = engine.run.mock.calls[0];
        expect(sessionId).not.toBe('owner-session');
        expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
        expect(options).toEqual({
            ephemeral: true,
            allowedToolNames: [],
            allowNotifications: false,
            allowMemoryWrites: false,
            recallWorkspace: false,
            modelRole: 'chat',
            signal: expect.any(AbortSignal),
            extraSystemInstruction: 'Style: warm.'
        });
        expect(sessionManager.load).not.toHaveBeenCalled();
        expect(sessionManager.touchActivity).not.toHaveBeenCalled();
        expect(sessionManager.updateUsage).not.toHaveBeenCalled();
        expect(engine.compressSession).not.toHaveBeenCalled();
    });

    it.each([false, true])(
        'streams only safe assistant text and fixed activity (private: %s)',
        async (isPrivate) => {
            const update = vi.fn<LiveTurn['update']>();
            const attachments: LiveTurn['attachments'] = [
                { name: 'note.txt', mime: 'text/plain', data: 'bm90ZQ==' }
            ];
            const visible = () => update.mock.calls.map(([event]) => event.delta).join('');
            const key = `sk-proj-${'a'.repeat(36)}`;
            const reply = `First words. ${key} TOKEN = sensitive-value last.`;
            engine.run.mockImplementationOnce(async (_prompt, onEvent) => {
                await onEvent({ type: 'thought', content: 'hidden reasoning' });
                await onEvent({ type: 'text', role: 'user', content: 'user input' });
                await onEvent({
                    type: 'tool_call',
                    toolName: 'hidden_tool',
                    toolArgs: { field: 'hidden arguments' }
                });
                await onEvent({ type: 'tool_response', content: 'hidden result' });
                const text = (content: string) =>
                    onEvent({ type: 'text', role: 'assistant', content });
                await text(`First words. ${key.slice(0, 31)}`);
                expect(visible()).toBe('First words. ');
                await text(`${key.slice(31)} TOKEN `);
                await text('= ');
                await text('sensiti');
                expect(visible()).not.toContain('sensiti');
                await text('ve-value last.');
                await onEvent({ type: 'done' });
                return reply;
            });

            const result = await supervisor.runCompanion(
                'review',
                new AbortController().signal,
                isPrivate,
                undefined,
                [],
                undefined,
                { attachments, update }
            );

            expect(engine.run.mock.calls[0][3]).toBeUndefined();
            expect(engine.run.mock.calls[0][5]).toMatchObject({
                companionAttachments: attachments
            });
            expect(visible()).toBe(DLPService.scrub(reply));
            expect(result).toBe(visible());
            expect(update).toHaveBeenCalledWith({ activity: 'Using a tool…', reset: true });
            expect(update).toHaveBeenCalledWith({ activity: 'Writing…' });
            expect(JSON.stringify(update.mock.calls)).not.toMatch(
                /hidden|user input|sensitive-value|aaaaaaa/
            );
            expect(sessionManager.load).toHaveBeenCalledTimes(isPrivate ? 0 : 1);
        }
    );

    it('withholds multiline private-key material split across chunks', async () => {
        const update = vi.fn<LiveTurn['update']>();
        engine.run.mockImplementationOnce(async (_prompt, onEvent) => {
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
        const result = await supervisor.runCompanion(
            'q',
            new AbortController().signal,
            true,
            undefined,
            [],
            undefined,
            { attachments: [], update }
        );
        expect(update.mock.calls.map(([event]) => event.delta).join('')).toBe('Safe. ');
        expect(result).not.toContain('hidden material');
    });

    it('does not forward late updates after cancellation', async () => {
        const update = vi.fn<LiveTurn['update']>();
        const controller = new AbortController();
        engine.run.mockImplementationOnce(async (_prompt, onEvent) => {
            await onEvent({ type: 'text', role: 'assistant', content: 'Visible. pending' });
            controller.abort();
            await onEvent({ type: 'text', role: 'assistant', content: ' late.' });
            await onEvent({ type: 'done' });
            throw new RunCancelledError();
        });
        const turn = supervisor.runCompanion(
            'q',
            controller.signal,
            true,
            undefined,
            [],
            undefined,
            { attachments: [], update }
        );
        await expect(turn).rejects.toBeInstanceOf(RunCancelledError);
        expect(update.mock.calls.map(([event]) => event.delta).join('')).toBe('Visible. ');
    });

    it('uses a fresh session id for every private turn', async () => {
        await supervisor.runCompanion('one', new AbortController().signal, true);
        await supervisor.runCompanion('two', new AbortController().signal, true);

        expect(engine.run.mock.calls[0][2]).not.toBe(engine.run.mock.calls[1][2]);
    });

    it('rejects with RunCancelledError when cancelled while running', async () => {
        // ARRANGE
        engine.run.mockImplementationOnce(
            (_prompt, _onEvent, _sid, _a, _s, options) =>
                new Promise<never>((_, reject) =>
                    options?.signal?.addEventListener('abort', () =>
                        reject(new RunCancelledError())
                    )
                )
        );
        const controller = new AbortController();

        // ACT
        const turn = supervisor.runCompanion('long', controller.signal, false);
        await vi.waitFor(() => expect(engine.run).toHaveBeenCalledOnce());
        controller.abort();

        // ASSERT
        await expect(turn).rejects.toBeInstanceOf(RunCancelledError);
        expect(supervisor.isBusy()).toBe(false);
    });

    it('rejects an already-cancelled turn without running it', async () => {
        const controller = new AbortController();
        controller.abort();

        await expect(
            supervisor.runCompanion('never', controller.signal, true)
        ).rejects.toBeInstanceOf(RunCancelledError);
        expect(engine.run).not.toHaveBeenCalled();
    });

    it('rejects with a scrubbed error on failure and scrubs the reply', async () => {
        // ARRANGE
        const secret = 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz';
        engine.run.mockRejectedValueOnce(new Error(`provider failed with ${secret}`));
        engine.run.mockResolvedValueOnce(`token ${secret}`);

        // ACT / ASSERT
        const failure = supervisor.runCompanion('x', new AbortController().signal, true);
        await expect(failure).rejects.toThrow('provider failed');
        await expect(failure).rejects.not.toThrow(secret);
        const reply = await supervisor.runCompanion('y', new AbortController().signal, true);
        expect(reply).not.toContain(secret);
    });
});

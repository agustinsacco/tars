import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Supervisor } from '../../supervisor/supervisor.js';
import { RunCancelledError } from '../../supervisor/tars-engine.js';
import type { TarsEvent } from '../../types/index.js';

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

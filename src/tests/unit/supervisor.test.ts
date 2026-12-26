import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Supervisor } from '../../harness/supervisor.js';
import type { TarsOutputHandler } from '../../types/index.js';

vi.mock('../../memory/memory-manager.js', () => {
    return {
        MemoryManager: vi.fn().mockImplementation(function MemoryManagerMock() {
            return {
                fullSync: vi.fn().mockResolvedValue(undefined),
                search: vi.fn().mockResolvedValue([])
            };
        })
    };
});

describe('Supervisor', () => {
    let supervisor: Supervisor;
    let mockGemini: any;
    let mockSessionManager: any;
    const ask = (text: string, onEvent: TarsOutputHandler) =>
        supervisor.run({ text, origin: 'discord', authority: 'owner', onEvent });

    beforeEach(() => {
        mockGemini = {
            run: vi.fn().mockImplementation(async (content: string, onEvent: any) => {
                await onEvent({ type: 'done' });
                return 'reply';
            }),
            turnContext: vi.fn().mockReturnValue('host facts'),
            compressSession: vi.fn().mockResolvedValue(true)
        };
        mockSessionManager = {
            load: vi.fn().mockResolvedValue('existing-session'),
            save: vi.fn().mockResolvedValue(undefined),
            updateUsage: vi.fn().mockResolvedValue(undefined),
            clear: vi.fn().mockResolvedValue(undefined),
            touchActivity: vi.fn().mockResolvedValue(undefined),
            forceInvalidate: vi.fn().mockResolvedValue(undefined),
            needsCompression: vi.fn().mockReturnValue(false),
            recordCompression: vi.fn().mockResolvedValue(undefined),
            getStats: vi.fn().mockReturnValue(null)
        };
        supervisor = new Supervisor(mockGemini as any, mockSessionManager as any);
    });

    it('should use existing session if available', async () => {
        const onEvent = vi.fn();
        await ask('hello', onEvent);

        expect(mockSessionManager.load).toHaveBeenCalled();
        expect(mockGemini.run).toHaveBeenCalledWith(
            'hello',
            expect.any(Function),
            'existing-session',
            undefined,
            undefined, // onStatus (not passed from this call site)
            expect.objectContaining({
                signal: expect.any(AbortSignal),
                context: 'host facts'
            })
        );
        expect(onEvent).toHaveBeenCalledWith({ type: 'done' });
    });

    it('should create new session if none exists', async () => {
        mockSessionManager.load.mockReturnValue(null);
        const onEvent = vi.fn();
        await ask('hello', onEvent);

        // Should NOT save a generated tars- ID anymore
        expect(mockSessionManager.save).not.toHaveBeenCalledWith(expect.stringContaining('tars-'));
        expect(mockGemini.run).toHaveBeenCalledWith(
            'hello',
            expect.any(Function),
            undefined,
            undefined,
            undefined, // onStatus (not passed from this call site)
            expect.objectContaining({
                signal: expect.any(AbortSignal),
                context: 'host facts'
            })
        );
    });

    it('should execute background tasks without persisting them in the active session', async () => {
        mockGemini.run.mockResolvedValueOnce('task output');
        const result = await supervisor.executeTask('background prompt');
        expect(result).toBe('task output');
        expect(mockGemini.run).toHaveBeenCalledWith(
            'background prompt',
            expect.any(Function),
            '00000000-0000-4000-8000-000000000001',
            undefined,
            undefined,
            {
                ephemeral: true,
                modelRole: 'background',
                context: 'host facts',
                gate: expect.any(Function),
                beforeRequest: expect.any(Function),
                signal: expect.any(AbortSignal)
            }
        );
    });

    it('shows scheduled work the recent conversation, and searches memory for its subject', async () => {
        mockGemini.recentConversation = vi.fn().mockResolvedValue('Owner: I paid the phone bill');
        await supervisor.executeTask('[SYSTEM: rules] Check the bill', {
            origin: 'pulse',
            about: 'Check the bill'
        });
        expect(mockGemini.recentConversation).toHaveBeenCalledWith('existing-session');
        expect(mockGemini.turnContext).toHaveBeenCalledWith(
            'Check the bill',
            expect.objectContaining({ origin: 'pulse', hints: ['Owner: I paid the phone bill'] })
        );
        // Unreadable history must not stop the task.
        mockGemini.recentConversation.mockRejectedValue(new Error('broken file'));
        expect(await supervisor.executeTask('task')).toBe('reply');
    });

    it('gives scheduled work every tool except messages and memory writes', async () => {
        await supervisor.executeTask('task');
        const { gate } = mockGemini.run.mock.calls[0][5];
        const allowed = (name: string, args: unknown = {}) =>
            gate({ id: 'call', name, args }) === undefined;
        expect(allowed('bash', { command: 'date' })).toBe(true);
        expect(allowed('write', { path: 'report.md' })).toBe(true);
        expect(allowed('read', { path: 'skills/health/SKILL.md' })).toBe(true);
        expect(allowed('web_fetch', { url: 'https://example.org' })).toBe(true);
        expect(allowed('invoke_extension_tool', { name: 'qt_get_positions', arguments: {} })).toBe(
            true
        );
        expect(allowed('manage_facts', { action: 'list' })).toBe(true);
        expect(allowed('manage_facts', { action: 'store', key: 'a', value: 'b' })).toBe(false);
        expect(allowed('memory')).toBe(false);
        expect(allowed('send_notification')).toBe(false);
    });

    it('runs worker events plan-only and signals idle on success and failure', async () => {
        const idle = vi.fn();
        supervisor.on('idle', idle);
        await supervisor.executeWorkerEvent('Untrusted worker event');
        expect(mockGemini.run).toHaveBeenCalledWith(
            expect.any(String),
            expect.any(Function),
            expect.any(String),
            undefined,
            undefined,
            expect.objectContaining({
                allowedToolNames: [],
                recallWorkspace: false,
                ephemeral: true
            })
        );
        expect(idle).toHaveBeenCalledOnce();
        mockGemini.run.mockRejectedValueOnce(new Error('inference failed'));
        await expect(supervisor.executeWorkerEvent('event')).rejects.toThrow('inference failed');
        expect(idle).toHaveBeenCalledTimes(2);
        expect(supervisor.isBusy()).toBe(false);
    });

    it('should track user activity on run', async () => {
        await ask('hello', vi.fn());
        expect(mockSessionManager.touchActivity).toHaveBeenCalled();
    });

    it('should learn session ID from gemini events', async () => {
        mockSessionManager.load.mockReturnValue(null);
        mockGemini.run.mockImplementation(async (content: string, onEvent: any) => {
            await onEvent({ type: 'text', content: '', sessionId: 'new-uuid' });
            await onEvent({ type: 'done' });
        });

        await ask('hello', vi.fn());

        expect(mockSessionManager.save).toHaveBeenCalledWith('new-uuid');
    });

    it('should handle errors from gemini cli', async () => {
        mockGemini.run.mockRejectedValue(new Error('CLI Error'));
        await expect(ask('hello', vi.fn())).rejects.toThrow('CLI Error');
        expect(supervisor.isBusy()).toBe(false);
    });

    it('should update usage stats from gemini done event', async () => {
        const usageStats = { inputTokens: 10, outputTokens: 20 };
        mockGemini.run.mockImplementation(async (content: string, onEvent: any) => {
            await onEvent({ type: 'done', usageStats });
        });

        await ask('hello', vi.fn());

        expect(mockSessionManager.updateUsage).toHaveBeenCalledWith(usageStats);
    });

    it('should trigger compression when context threshold is exceeded', async () => {
        mockSessionManager.needsCompression.mockReturnValue(true);
        const usageStats = { inputTokens: 600000, outputTokens: 5000 };
        mockGemini.run.mockImplementation(async (content: string, onEvent: any) => {
            await onEvent({ type: 'done', usageStats });
        });

        const events: any[] = [];
        await ask('hello', (event) => void events.push(event));

        expect(mockGemini.compressSession).toHaveBeenCalled();
        expect(mockSessionManager.recordCompression).toHaveBeenCalled();

        // Verify compression is silent (no user-facing messages)
        const compressionEvents = events.filter(
            (e) =>
                e.type === 'text' &&
                (e.content?.includes('Compacting') || e.content?.includes('compacted'))
        );
        expect(compressionEvents).toHaveLength(0);
    });

    it('should NOT trigger compression when under threshold', async () => {
        mockSessionManager.needsCompression.mockReturnValue(false);
        const usageStats = { inputTokens: 100, outputTokens: 50 };
        mockGemini.run.mockImplementation(async (content: string, onEvent: any) => {
            await onEvent({ type: 'done', usageStats });
        });

        await ask('hello', vi.fn());

        expect(mockGemini.compressSession).not.toHaveBeenCalled();
    });

    it('should gracefully handle compression failure', async () => {
        mockSessionManager.needsCompression.mockReturnValue(true);
        mockGemini.compressSession.mockRejectedValue(new Error('Compression timeout'));
        mockGemini.run.mockImplementation(async (content: string, onEvent: any) => {
            await onEvent({
                type: 'done',
                usageStats: { inputTokens: 600000, outputTokens: 5000 }
            });
        });

        const events: any[] = [];
        // Compression failures are now silent - should not throw
        await expect(ask('hello', (event) => void events.push(event))).resolves.not.toThrow();

        // Verify no user-facing error message was sent (silent compression)
        const errorEvents = events.filter(
            (e) => e.type === 'text' && e.content?.includes('Memory compaction failed')
        );
        expect(errorEvents).toHaveLength(0);
    });

    it('records a compression only when history was actually compacted', async () => {
        // ARRANGE
        mockSessionManager.needsCompression.mockReturnValue(true);
        mockGemini.compressSession.mockResolvedValue(false);
        mockGemini.run.mockImplementation(async (content: string, onEvent: any) => {
            await onEvent({
                type: 'done',
                usageStats: { inputTokens: 600000, outputTokens: 5000 }
            });
        });

        // ACT
        await ask('hello', vi.fn());

        // ASSERT
        expect(mockGemini.compressSession).toHaveBeenCalledWith(
            false,
            'existing-session',
            expect.any(AbortSignal)
        );
        expect(mockSessionManager.recordCompression).not.toHaveBeenCalled();
    });

    it('waits for asynchronous event delivery before completing a run', async () => {
        // ARRANGE
        const sequence: string[] = [];
        mockGemini.run.mockImplementation(async (content: string, onEvent: any) => {
            await onEvent({ type: 'text', role: 'assistant', content: 'hello' });
            sequence.push('engine-finished');
        });

        // ACT
        await ask('hello', async () => {
            await Promise.resolve();
            sequence.push('event-delivered');
        });

        // ASSERT
        expect(sequence).toEqual(['event-delivered', 'engine-finished']);
    });

    it('refuses an owner turn with the busy message only when the owner queue is full', async () => {
        // ARRANGE: one active turn and a full owner queue (8 waiting)
        let resolveRun: () => void;
        const runPromise = new Promise<void>((resolve) => {
            resolveRun = resolve;
        });
        mockGemini.run.mockImplementation(async () => {
            await runPromise;
        });
        const accepted = Array.from({ length: 9 }, (_, i) => ask(`turn ${i}`, vi.fn()));
        await vi.waitFor(() => expect(mockGemini.run).toHaveBeenCalledTimes(1));

        // ACT / ASSERT
        await expect(ask('one too many', vi.fn())).rejects.toThrow(/retry in a moment/);

        // Clean up
        resolveRun!();
        await Promise.all(accepted);
        expect(mockGemini.run).toHaveBeenCalledTimes(9);
    });
});

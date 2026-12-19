import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Supervisor } from '../../supervisor/supervisor.js';
import { RunCancelledError } from '../../supervisor/tars-engine.js';
import { ExecutionBusyError } from '../../supervisor/execution-busy-error.js';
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
    options?: { signal?: AbortSignal; allowedToolNames?: readonly string[] }
) => Promise<string>;

interface Gate {
    readonly promise: Promise<void>;
    open: () => void;
}

function gate(): Gate {
    let open: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { promise, open };
}

/** Resolves when the signal aborts, then rejects like the engine does. */
function untilAborted(signal: AbortSignal | undefined): Promise<never> {
    return new Promise<never>((_, reject) => {
        signal?.addEventListener('abort', () => reject(new RunCancelledError()), { once: true });
    });
}

describe('Supervisor scheduler', () => {
    let engine: { run: ReturnType<typeof vi.fn<EngineRun>>; [key: string]: unknown };
    let sessionManager: Record<string, ReturnType<typeof vi.fn>>;
    let supervisor: Supervisor;
    const order: string[] = [];

    beforeEach(() => {
        order.length = 0;
        engine = {
            run: vi.fn<EngineRun>(async (prompt) => {
                order.push(prompt);
                return `reply to ${prompt}`;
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

    function blockFirstRun(): Gate {
        const first = gate();
        engine.run.mockImplementationOnce(async (prompt) => {
            order.push(prompt);
            await first.promise;
            return '';
        });
        return first;
    }

    it('queues owner turns FIFO behind the active run and emits idle once drained', async () => {
        // ARRANGE
        const first = blockFirstRun();
        const idle = vi.fn();
        supervisor.on('idle', idle);

        // ACT
        const runs = ['a', 'b', 'c'].map((text) => supervisor.run(text, vi.fn()));
        expect(supervisor.isBusy()).toBe(true);
        first.open();
        await Promise.all(runs);

        // ASSERT
        expect(order).toEqual(['a', 'b', 'c']);
        expect(idle).toHaveBeenCalledOnce();
        expect(supervisor.isBusy()).toBe(false);
    });

    it('starts waiting owner turns before waiting background work', async () => {
        // ARRANGE
        const first = blockFirstRun();
        const active = supervisor.executeTask('cron active');

        // ACT
        const background = supervisor.executeTask('cron queued');
        const owner = supervisor.run('owner', vi.fn());
        first.open();
        await Promise.all([active, background, owner]);

        // ASSERT
        expect(order).toEqual(['cron active', 'owner', 'cron queued']);
    });

    it('cancels a queued owner turn without running it', async () => {
        // ARRANGE
        const first = blockFirstRun();
        const active = supervisor.run('active', vi.fn());
        const controller = new AbortController();
        const events: TarsEvent[] = [];

        // ACT
        const queued = supervisor.run(
            'queued',
            (event) => events.push(event),
            undefined,
            undefined,
            undefined,
            {
                signal: controller.signal
            }
        );
        controller.abort();
        await queued;
        first.open();
        await active;

        // ASSERT
        expect(order).toEqual(['active']);
        expect(events).toEqual([{ type: 'error', error: 'Run cancelled.' }]);
    });

    it('aborts the engine signal of a running owner turn', async () => {
        // ARRANGE
        let engineSignal: AbortSignal | undefined;
        engine.run.mockImplementationOnce(async (_prompt, _onEvent, _sid, _a, _s, options) => {
            engineSignal = options?.signal;
            return untilAborted(options?.signal);
        });
        const controller = new AbortController();
        const events: TarsEvent[] = [];

        // ACT
        const running = supervisor.run(
            'long',
            (event) => events.push(event),
            undefined,
            undefined,
            undefined,
            {
                signal: controller.signal
            }
        );
        await vi.waitFor(() => expect(engineSignal).toBeDefined());
        controller.abort();
        await running;

        // ASSERT
        expect(engineSignal?.aborted).toBe(true);
        expect(events).toEqual([{ type: 'error', error: 'Run cancelled.' }]);
        expect(supervisor.isBusy()).toBe(false);
    });

    it('preempts a tool-free worker event for an arriving owner turn', async () => {
        // ARRANGE
        engine.run.mockImplementationOnce(async (_prompt, _onEvent, _sid, _a, _s, options) =>
            untilAborted(options?.signal)
        );
        const worker = supervisor.executeWorkerEvent('worker event');
        await vi.waitFor(() => expect(engine.run).toHaveBeenCalledOnce());

        // ACT
        const owner = supervisor.run('owner', vi.fn());

        // ASSERT
        await expect(worker).rejects.toBeInstanceOf(ExecutionBusyError);
        await owner;
        expect(order).toEqual(['owner']);
    });

    it('does not preempt background work after a tool started', async () => {
        // ARRANGE
        const release = gate();
        engine.run.mockImplementationOnce(async (_prompt, onEvent, _sid, _a, _s, options) => {
            await onEvent({ type: 'tool_call', toolName: 'fetch_page' });
            await release.promise;
            expect(options?.signal?.aborted).toBe(false);
            return 'done';
        });
        const background = supervisor.executeTask('pulse', { preemptible: true });
        await vi.waitFor(() => expect(engine.run).toHaveBeenCalledOnce());

        // ACT
        const owner = supervisor.run('owner', vi.fn());
        release.open();

        // ASSERT
        await expect(background).resolves.toBe('done');
        await owner;
        expect(order).toEqual(['owner']);
    });

    it('does not preempt non-preemptible background tasks', async () => {
        // ARRANGE
        const release = gate();
        engine.run.mockImplementationOnce(async () => {
            await release.promise;
            return 'cron done';
        });
        const cron = supervisor.executeTask('cron');
        await vi.waitFor(() => expect(engine.run).toHaveBeenCalledOnce());

        // ACT
        const owner = supervisor.run('owner', vi.fn());
        release.open();

        // ASSERT
        await expect(cron).resolves.toBe('cron done');
        await owner;
    });

    it('enforces a background deadline by aborting the run', async () => {
        // ARRANGE
        engine.run.mockImplementationOnce(async (_prompt, _onEvent, _sid, _a, _s, options) =>
            untilAborted(options?.signal)
        );

        // ACT / ASSERT
        await expect(supervisor.executeTask('slow', { timeoutMs: 20 })).rejects.toThrow(
            /exceeded its 1-minute deadline/
        );
        expect(supervisor.isBusy()).toBe(false);
    });

    it('refuses background work beyond the background queue limit', async () => {
        // ARRANGE
        const first = blockFirstRun();
        const active = supervisor.run('owner', vi.fn());
        const queued = Array.from({ length: 4 }, (_, i) => supervisor.executeTask(`task ${i}`));

        // ACT / ASSERT
        await expect(supervisor.executeTask('one too many')).rejects.toBeInstanceOf(
            ExecutionBusyError
        );
        first.open();
        await Promise.all([active, ...queued]);
    });

    it('narrows the background allowlist without widening it', async () => {
        // ACT
        await supervisor.executeTask('scoped', {
            allowNotifications: true,
            allowedToolNames: ['send_notification', 'bash', 'invoke_extension_tool']
        });
        await supervisor.executeTask('dream', { allowMemoryWrites: true });

        // ASSERT
        expect(engine.run.mock.calls[0][5]?.allowedToolNames).toEqual(['send_notification']);
        expect(engine.run.mock.calls[1][5]?.allowedToolNames).toEqual([
            'web_search',
            'fetch_page',
            'memory'
        ]);
    });

    it('retries a context overflow only when the failed attempt started no tool', async () => {
        // ARRANGE
        const overflow = new Error('request exceeds the available context size');
        engine.run.mockRejectedValueOnce(overflow);
        const events: TarsEvent[] = [];

        // ACT: clean overflow is retried after forced compaction
        await supervisor.run('clean', (event) => events.push(event));
        engine.run.mockImplementationOnce(async (_prompt, onEvent) => {
            await onEvent({ type: 'tool_call', toolName: 'send_notification' });
            throw overflow;
        });
        await supervisor.run('after tool', (event) => events.push(event));

        // ASSERT
        expect(engine.compressSession).toHaveBeenCalledWith(
            true,
            'owner-session',
            expect.any(AbortSignal)
        );
        expect(order).toEqual(['clean']);
        expect(engine.run).toHaveBeenCalledTimes(3);
        expect(events.at(-1)).toEqual({ type: 'error', error: overflow.message });
    });
});

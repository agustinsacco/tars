import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handleAttention } from '../../attention/attention-service.js';
import { withAttentionStore } from '../../attention/attention-store.js';
import { occurrenceId } from '../../attention/task-schedule.js';
import type { Config } from '../../config/config.js';
import { CronService, parseTaskOutcome } from '../../supervisor/cron-service.js';
import { ExecutionBusyError } from '../../supervisor/execution-busy-error.js';
import type { Supervisor } from '../../supervisor/supervisor.js';
import { TaskFileStore } from '../../supervisor/task-file-store.js';
import type { Task } from '../../types/index.js';

const ok = JSON.stringify({
    status: 'ok',
    changed: true,
    requiresAttention: false,
    summary: 'Finished.'
});
let home: string;
let at: Date;
let tasks: TaskFileStore;
let config: Pick<Config, 'homeDir' | 'taskFilePath' | 'primaryChannel' | 'channels'>;
const executeTask = vi.fn();
const executeWorkerEvent = vi.fn();
const isBusy = vi.fn();
const notifyTo = vi.fn();
const hasChannel = vi.fn();
let service: CronService;

function newService(): CronService {
    return new CronService(
        { executeTask, executeWorkerEvent, isBusy } as unknown as Supervisor,
        config,
        { notifyTo, hasChannel }
    );
}

function later(ms: number): Date {
    return new Date(at.getTime() + ms);
}

function task(fields: Partial<Task> = {}): Task {
    const iso = at.toISOString();
    return {
        id: 'task-a',
        title: 'Call',
        prompt: 'Call the supplier.',
        schedule: iso,
        nextRun: iso,
        mode: 'notify',
        source: 'user',
        enabled: true,
        createdAt: iso,
        updatedAt: iso,
        failedCount: 0,
        ...fields
    };
}

beforeEach(async () => {
    vi.resetAllMocks();
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'tars-cron-'));
    at = new Date();
    config = {
        homeDir: home,
        taskFilePath: path.join(home, 'data', 'tasks.json'),
        primaryChannel: 'discord',
        channels: { discord: { enabled: true } }
    };
    tasks = new TaskFileStore(config.taskFilePath);
    executeTask.mockResolvedValue(ok);
    executeWorkerEvent.mockResolvedValue(ok);
    hasChannel.mockReturnValue(true);
    notifyTo.mockResolvedValue(undefined);
    service = newService();
});

afterEach(async () => {
    service.stop();
    vi.restoreAllMocks();
    await fs.rm(home, { recursive: true, force: true });
});

describe('CronService occurrences', () => {
    it('delivers a direct reminder even while the model lane is occupied', async () => {
        let complete!: (value: string) => void;
        executeTask.mockReturnValue(
            new Promise<string>((resolve) => {
                complete = resolve;
            })
        );
        await tasks.addTask(task({ id: 'busy-agent', mode: 'silent' }));
        await service.runOnce(at);
        await vi.waitFor(() => expect(executeTask).toHaveBeenCalledOnce());
        await tasks.addTask(task({ kind: 'reminder' }));
        await service.runOnce(later(100));
        await vi.waitFor(() =>
            expect(notifyTo).toHaveBeenCalledWith('discord', 'Call the supplier.')
        );
        expect(executeWorkerEvent).not.toHaveBeenCalled();
        expect(withAttentionStore(home, (store) => store.listInbox(later(1000)))).toMatchObject([
            { reminder: true }
        ]);
        complete(ok);
        await vi.waitFor(async () =>
            expect((await tasks.loadTasks()).every((entry) => !entry.enabled)).toBe(true)
        );
    });

    it('recovers a committed outcome and outbox if writing the task projection fails', async () => {
        const reminder = task({ kind: 'reminder' });
        await tasks.addTask(reminder);
        const rename = vi
            .spyOn(fs, 'rename')
            .mockRejectedValueOnce(new Error('temporary projection failure'));
        await service.runOnce(at);
        expect((await tasks.loadTasks())[0].enabled).toBe(true);
        expect(
            withAttentionStore(home, (store) => store.occurrence(occurrenceId(reminder))?.state)
        ).toBe('settled');
        await vi.waitFor(() => expect(notifyTo).toHaveBeenCalledOnce());
        rename.mockRestore();
        service.stop();
        service = newService();
        await service.runOnce(later(1_000));
        expect((await tasks.loadTasks())[0].enabled).toBe(false);
        const { items } = (await handleAttention(home, 'GET', '/v2/inbox', null)) as {
            items: unknown[];
        };
        expect(items).toHaveLength(1);
        expect(notifyTo).toHaveBeenCalledOnce();
    });

    it('retries a known not-sent delivery after restart without rerunning the task', async () => {
        hasChannel.mockReturnValue(false);
        await tasks.addTask(task());
        await service.runOnce(at);
        await vi.waitFor(() => expect(hasChannel).toHaveBeenCalled());
        expect(notifyTo).not.toHaveBeenCalled();
        service.stop();
        service = newService();
        hasChannel.mockReturnValue(true);
        await service.runOnce(later(120_000));
        await vi.waitFor(() => expect(notifyTo).toHaveBeenCalledWith('discord', 'Finished.'));
        expect(executeTask).toHaveBeenCalledTimes(1);
    });

    it('does not replay ambiguous transport failures or in-flight legacy agent effects', async () => {
        const interrupted = task({ id: 'interrupted', mode: 'silent' });
        await tasks.addTask(interrupted);
        withAttentionStore(home, (store) => store.beginOccurrence(occurrenceId(interrupted)));
        await tasks.addTask(task({ kind: 'reminder' }));
        notifyTo.mockRejectedValue(new Error('Connection reset after dispatch'));
        await service.runOnce(at);
        await vi.waitFor(() => {
            expect(
                withAttentionStore(home, (store) => store.listInbox(later(1_000)))[0]?.state
            ).toBe('delivery-unknown');
        });
        await vi.waitFor(async () =>
            expect((await tasks.loadTasks()).every((entry) => !entry.enabled)).toBe(true)
        );
        await service.runOnce(later(120_000));
        expect(notifyTo).toHaveBeenCalledOnce();
        expect(executeTask).not.toHaveBeenCalled();
    });

    it('pauses legacy scripts regardless of schedule shape and preserves their inventory', async () => {
        await tasks.addTask(task({ monitorScript: 'echo legacy', schedule: '* * * * *' }));
        await tasks.addTask(task({ id: 'once', monitorScript: 'echo another' }));
        const projection = await handleAttention(home, 'GET', '/v2/calendar', null);
        expect(projection).toMatchObject({
            tasks: [
                { enabled: false, blockedReason: expect.stringContaining('script is paused') },
                { enabled: false, blockedReason: expect.stringContaining('script is paused') }
            ]
        });
        await service.runOnce(at);
        expect(executeTask).not.toHaveBeenCalled();
        expect(executeWorkerEvent).not.toHaveBeenCalled();
        expect((await tasks.loadTasks()).map(({ monitorScript }) => monitorScript)).toEqual([
            'echo legacy',
            'echo another'
        ]);
    });

    it('uses the tool-free lane for modern agent jobs and defers exact busy errors only', async () => {
        executeWorkerEvent
            .mockRejectedValueOnce(new ExecutionBusyError())
            .mockRejectedValueOnce(new Error('provider was busy failing'));
        await tasks.addTask(task({ kind: 'agent', mode: 'on-failure' }));
        await service.runOnce(at);
        await vi.waitFor(() => expect(executeWorkerEvent).toHaveBeenCalledOnce());
        expect((await tasks.loadTasks())[0].failedCount).toBe(0);
        await service.runOnce(later(120_000));
        await vi.waitFor(() =>
            expect(notifyTo).toHaveBeenCalledWith(
                'discord',
                expect.stringContaining('provider was busy failing')
            )
        );
        expect(executeTask).not.toHaveBeenCalled();
        expect((await tasks.loadTasks())[0].failedCount).toBe(1);
    });

    it('retains the receipt but does not alert when the owner cancels a running occurrence', async () => {
        let complete!: (value: string) => void;
        executeWorkerEvent.mockReturnValue(
            new Promise<string>((resolve) => {
                complete = resolve;
            })
        );
        const pending = task({ kind: 'agent' });
        await tasks.addTask(pending);
        await service.runOnce(at);
        await vi.waitFor(() => expect(executeWorkerEvent).toHaveBeenCalledOnce());
        await handleAttention(home, 'PATCH', '/v2/calendar/task-a', { enabled: false });
        complete(ok);
        await vi.waitFor(() => {
            expect(
                withAttentionStore(home, (store) => store.occurrence(occurrenceId(pending)))
            ).toMatchObject({
                state: 'settled',
                projection: expect.stringContaining('"superseded":true')
            });
        });
        expect(withAttentionStore(home, (store) => store.listInbox(later(60_000)))).toHaveLength(0);
        expect(notifyTo).not.toHaveBeenCalled();
    });

    it('rejects malformed or empty model output instead of treating it as success', () => {
        expect(parseTaskOutcome(ok)).toMatchObject({ status: 'ok' });
        expect(parseTaskOutcome('done')).toMatchObject({ status: 'error' });
        expect(parseTaskOutcome(`preamble\n${ok}`)).toMatchObject({ status: 'error' });
        expect(parseTaskOutcome('')).toMatchObject({ status: 'error' });
    });
});

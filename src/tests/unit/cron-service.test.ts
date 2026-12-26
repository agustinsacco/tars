import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handleAttention } from '../../attention/attention-service.js';
import { withAttentionStore } from '../../attention/attention-store.js';
import { occurrenceId } from '../../attention/task-schedule.js';
import type { Config } from '../../config/config.js';
import { CronService } from '../../supervisor/cron-service.js';
import { ExecutionBusyError } from '../../harness/execution-busy-error.js';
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
const notifyTo = vi.fn();
const hasChannel = vi.fn();
const announce = vi.fn();
let service: CronService;

function newService(): CronService {
    return new CronService({ executeTask }, config, { notifyTo, hasChannel }, { announce });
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
    hasChannel.mockReturnValue(true);
    notifyTo.mockResolvedValue(undefined);
    announce.mockImplementation((_alert, send) => send());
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
            expect(notifyTo).toHaveBeenCalledWith(
                'discord',
                '**Reminder: Call**\n\n- Call the supplier.'
            )
        );
        expect(withAttentionStore(home, (store) => store.listInbox(later(1000)))).toMatchObject([
            { reminder: true }
        ]);
        complete(ok);
        await vi.waitFor(async () =>
            expect((await tasks.loadTasks()).every((entry) => !entry.enabled)).toBe(true)
        );
    });

    it('sends the shared layout through the conversation, with the report only in Inbox', async () => {
        executeTask.mockResolvedValue(
            JSON.stringify({
                status: 'ok',
                changed: true,
                requiresAttention: false,
                headline: 'Portfolio is up 2 percent',
                points: ['Fund A gained the most.'],
                details: '| Fund | Change |\n|---|---|\n| A | 4% |'
            })
        );
        await tasks.addTask(task({ title: 'Weekly review' }));
        await service.runOnce(at);
        await vi.waitFor(() => expect(announce).toHaveBeenCalledOnce());
        const message =
            '**Portfolio is up 2 percent**\n\n- Fund A gained the most.\n\n_Weekly review · Full report in Inbox_';
        expect(announce.mock.calls[0][0]).toEqual({
            id: expect.stringMatching(/^alert_/),
            origin: 'schedule',
            message,
            record: expect.stringContaining('| A | 4% |')
        });
        expect(notifyTo).toHaveBeenCalledExactlyOnceWith('discord', message);
        expect(executeTask.mock.calls[0][0]).toMatch(/usual tone, reply length and language/);
    });

    it('reaches the app when Discord is off', async () => {
        config.primaryChannel = 'terminal' as never;
        await tasks.addTask(task({ kind: 'reminder' }));
        await service.runOnce(at);
        await vi.waitFor(() => expect(announce).toHaveBeenCalledOnce());
        expect(notifyTo).not.toHaveBeenCalled();
        await vi.waitFor(() =>
            expect(
                withAttentionStore(home, (store) => store.listInbox(later(1_000)))
            ).toMatchObject([{ state: 'delivered' }])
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
        await vi.waitFor(() =>
            expect(notifyTo).toHaveBeenCalledWith('discord', '**Call**\n\n- Finished.')
        );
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

    it('keeps an interrupted recurring task scheduled and reports the run it lost', async () => {
        const interrupted = task({ schedule: '0 9 * * *', mode: 'on-failure' });
        await tasks.addTask(interrupted);
        withAttentionStore(home, (store) => store.beginOccurrence(occurrenceId(interrupted)));
        await service.runOnce(at);
        await vi.waitFor(() =>
            expect(notifyTo).toHaveBeenCalledWith(
                'discord',
                expect.stringContaining('TARS stopped during this run')
            )
        );
        const [saved] = await tasks.loadTasks();
        expect(saved.enabled).toBe(true);
        expect(Date.parse(saved.nextRun)).toBeGreaterThan(at.getTime());
        expect(executeTask).not.toHaveBeenCalled();
    });

    describe('with a check script', () => {
        const due = async () => {
            const [saved] = await tasks.loadTasks();
            await tasks.updateTask(saved.id, (current) => {
                current.nextRun = new Date(Date.now() - 1_000).toISOString();
            });
            await service.runOnce();
            await vi.waitFor(async () =>
                expect(Date.parse((await tasks.loadTasks())[0].nextRun)).toBeGreaterThan(Date.now())
            );
            return (await tasks.loadTasks())[0];
        };

        it('asks the model only when the output changed', async () => {
            const watched = path.join(home, 'watched.txt');
            await fs.writeFile(watched, 'price 10');
            await tasks.addTask(
                task({ monitorScript: `cat ${watched}`, schedule: '0 9 * * *', mode: 'on-change' })
            );
            await due();
            expect(executeTask).toHaveBeenCalledOnce();
            expect(executeTask.mock.calls[0][0]).toContain('price 10');
            await due();
            expect(executeTask).toHaveBeenCalledOnce();
            await fs.writeFile(watched, 'price 11');
            await due();
            expect(executeTask).toHaveBeenCalledTimes(2);
            expect(executeTask.mock.calls[1][0]).toContain('price 11');
        });

        const baseline = 'a'.repeat(64);
        it('reports a failed script without asking the model or accepting a new baseline', async () => {
            await tasks.addTask(
                task({
                    monitorScript: 'echo broken >&2; exit 3',
                    schedule: '0 9 * * *',
                    mode: 'on-failure',
                    lastMonitorHash: baseline
                })
            );
            const saved = await due();
            expect(executeTask).not.toHaveBeenCalled();
            expect(saved).toMatchObject({
                enabled: true,
                failedCount: 1,
                lastMonitorHash: baseline
            });
            await vi.waitFor(() =>
                expect(notifyTo).toHaveBeenCalledWith(
                    'discord',
                    expect.stringContaining('Check script failed')
                )
            );
        });

        it('runs the script once when the owner goes first', async () => {
            const runs = path.join(home, 'runs.txt');
            executeTask.mockRejectedValueOnce(new ExecutionBusyError());
            await tasks.addTask(
                task({ monitorScript: `echo x >> ${runs}; echo changed`, schedule: '0 9 * * *' })
            );
            await service.runOnce(at);
            await vi.waitFor(() => expect(executeTask).toHaveBeenCalledOnce());
            await vi.waitFor(async () => {
                await service.runOnce(later(60_000));
                expect(executeTask).toHaveBeenCalledTimes(2);
            });
            expect(executeTask.mock.calls[1][0]).toContain('changed');
            expect(await fs.readFile(runs, 'utf8')).toBe('x\n');
        });

        it('checks a change again when the model could not handle it', async () => {
            executeTask.mockRejectedValueOnce(new Error('model offline'));
            await tasks.addTask(task({ monitorScript: 'echo same', schedule: '0 9 * * *' }));
            expect((await due()).lastMonitorHash).toBeUndefined();
            await due();
            expect(executeTask).toHaveBeenCalledTimes(2);
        });
    });

    it('runs an agent job in the full-tool lane and defers exact busy errors only', async () => {
        executeTask
            .mockRejectedValueOnce(new ExecutionBusyError())
            .mockRejectedValueOnce(new Error('provider was busy failing'));
        await tasks.addTask(task({ kind: 'agent', mode: 'on-failure' }));
        await service.runOnce(at);
        await vi.waitFor(() => expect(executeTask).toHaveBeenCalledOnce());
        expect(executeTask).toHaveBeenCalledWith(expect.stringContaining('Call the supplier.'), {
            origin: 'schedule',
            preemptible: true,
            about: 'Call the supplier.'
        });
        expect((await tasks.loadTasks())[0].failedCount).toBe(0);
        await service.runOnce(later(120_000));
        await vi.waitFor(() =>
            expect(notifyTo).toHaveBeenCalledWith(
                'discord',
                expect.stringContaining('provider was busy failing')
            )
        );
        expect((await tasks.loadTasks())[0].failedCount).toBe(1);
    });

    it('retains the receipt but does not alert when the owner cancels a running occurrence', async () => {
        let complete!: (value: string) => void;
        executeTask.mockReturnValue(
            new Promise<string>((resolve) => {
                complete = resolve;
            })
        );
        const pending = task({ kind: 'agent' });
        await tasks.addTask(pending);
        await service.runOnce(at);
        await vi.waitFor(() => expect(executeTask).toHaveBeenCalledOnce());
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
});

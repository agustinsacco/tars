import { createHash } from 'node:crypto';
import path from 'node:path';

import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

import { withAttentionStore, type AttentionNotice } from '../attention/attention-store.js';
import {
    DeliveryNotSentError,
    drainAttentionOutbox,
    attentionDestination
} from '../attention/delivery-outbox.js';
import {
    calculateTaskSchedule,
    nextDigestAt,
    occurrenceId,
    taskRevision
} from '../attention/task-schedule.js';
import type { ChannelManager } from '../channels/channel-manager.js';
import type { Config } from '../config/config.js';
import type { Task } from '../types/index.js';
import { DLPService } from '../utils/dlp-service.js';
import logger from '../utils/logger.js';
import { ExecutionBusyError } from '../harness/execution-busy-error.js';
import type { Supervisor } from '../harness/supervisor.js';
import { TaskDigestStore } from './task-digest-store.js';
import { TaskFileStore } from './task-file-store.js';

const TaskOutcomeSchema = z
    .object({
        status: z.enum(['ok', 'warning', 'error']),
        changed: z.boolean(),
        requiresAttention: z.boolean(),
        summary: z.string().trim().min(1).max(8_000)
    })
    .strict();
type TaskOutcome = z.infer<typeof TaskOutcomeSchema>;
type TaskProjection = Pick<
    Task,
    'enabled' | 'lastRun' | 'failedCount' | 'nextRun' | 'lastOutcomeFingerprint'
>;
const CATCH_UP_MS = 24 * 60 * 60_000;

function safeError(error: unknown): string {
    return DLPService.scrub(error instanceof Error ? error.message : String(error)).slice(0, 2_000);
}

function failed(summary: string): TaskOutcome {
    return { status: 'error', changed: true, requiresAttention: true, summary };
}

function scheduleFor(task: Task, now: Date): { nextRun: string; recurring: boolean } {
    if (task.kind !== undefined || task.zone)
        return calculateTaskSchedule(task.schedule, now, task.zone);
    // Preserve the legacy parser for jobs already in tasks.json.
    try {
        const nextRun = CronExpressionParser.parse(task.schedule, { currentDate: now })
            .next()
            .toISOString();
        if (nextRun) return { nextRun, recurring: true };
    } catch {
        const instant = new Date(task.schedule);
        if (task.schedule.includes('-') && Number.isFinite(instant.getTime())) {
            return { nextRun: instant.toISOString(), recurring: false };
        }
    }
    throw new Error('Invalid schedule');
}

export class CronService {
    private interval: NodeJS.Timeout | null = null;
    private stopped = false;
    private scanning = false;
    private runningAgents = false;
    private dispatching = false;
    private readonly home: string;
    private readonly taskStore: TaskFileStore;
    private readonly digestStore: TaskDigestStore;
    private static readonly POLL_INTERVAL_MS = 60_000;

    constructor(
        private readonly supervisor: Pick<
            Supervisor,
            'executeTask' | 'executeWorkerEvent' | 'isBusy'
        >,
        private readonly config: Pick<
            Config,
            'homeDir' | 'taskFilePath' | 'primaryChannel' | 'channels'
        >,
        private readonly channelManager: Pick<ChannelManager, 'hasChannel' | 'notifyTo'>
    ) {
        this.home = config.homeDir || path.dirname(path.dirname(config.taskFilePath));
        this.taskStore = new TaskFileStore(config.taskFilePath);
        this.digestStore = new TaskDigestStore(
            path.join(this.home, 'data', 'task-notification-digest.json')
        );
    }

    public async start(): Promise<void> {
        if (this.interval) return;
        this.stopped = false;
        this.interval = setInterval(() => void this.runOnce(), CronService.POLL_INTERVAL_MS);
        logger.info('⏰ Cron service started (60s poll)');
        await this.runOnce();
    }

    public stop(): void {
        this.stopped = true;
        if (this.interval) clearInterval(this.interval);
        this.interval = null;
    }

    /** Clock-driven reminders and dispatch do not queue behind model work. */
    public async runOnce(now: Date = new Date()): Promise<void> {
        if (this.stopped || this.scanning) return;
        this.scanning = true;
        try {
            const due = (await this.taskStore.loadTasks())
                .filter((task) => task.enabled && task.nextRun <= now.toISOString())
                .sort((a, b) => a.nextRun.localeCompare(b.nextRun));
            for (const task of due.filter(
                (task) => task.kind === 'reminder' || task.monitorScript
            )) {
                await this.runSafely(task, now);
            }
            await this.importLegacyDigest(now).catch((error: unknown) =>
                logger.warn(`Legacy digest could not be read: ${safeError(error)}`)
            );
            this.dispatch(now);

            const agents = due.filter((task) => task.kind !== 'reminder' && !task.monitorScript);
            if (agents.length && !this.runningAgents) {
                this.runningAgents = true;
                void (async () => {
                    for (const task of agents) {
                        if (this.stopped) break;
                        const checkedAt = new Date(Math.max(now.getTime(), Date.now()));
                        await this.runSafely(task, checkedAt);
                        this.dispatch(checkedAt);
                    }
                })().finally(() => {
                    this.runningAgents = false;
                });
            }
        } catch (error: unknown) {
            logger.error(`Cron scan failed: ${safeError(error)}`);
            this.dispatch(now);
        } finally {
            this.scanning = false;
        }
    }

    private async runSafely(task: Task, now: Date): Promise<void> {
        try {
            await this.runTask(task, now);
        } catch (error: unknown) {
            logger.error(`Cron could not settle task ${task.id}: ${safeError(error)}`);
        }
    }

    private async runTask(task: Task, now: Date): Promise<void> {
        const id = occurrenceId(task);
        let runModel = false;
        await this.taskStore.updateTask(task.id, (current) => {
            if (!current.enabled || occurrenceId(current) !== id) return false;
            const recorded = withAttentionStore(this.home, (store) => store.occurrence(id));
            if (recorded?.state === 'settled' && recorded.projection) {
                const { task: projection } = JSON.parse(recorded.projection) as {
                    task: TaskProjection | null;
                };
                if (projection) Object.assign(current, projection);
                else current.enabled = false;
                return;
            }
            if (current.monitorScript) {
                this.commit(
                    current,
                    id,
                    failed('Legacy monitor script is paused; replace or delete the task.'),
                    now,
                    { pause: true }
                );
                return;
            }
            let timing: ReturnType<typeof scheduleFor>;
            try {
                timing = scheduleFor(current, now);
            } catch {
                this.commit(
                    current,
                    id,
                    failed('Schedule is invalid; review the calendar entry.'),
                    now,
                    { pause: true }
                );
                return;
            }
            if (recorded?.state === 'running') {
                this.commit(
                    current,
                    id,
                    failed(
                        'Execution was interrupted without a receipt. Check the outcome; this occurrence was not replayed.'
                    ),
                    now,
                    { pause: true }
                );
                return;
            }
            if (now.getTime() - Date.parse(current.nextRun) > CATCH_UP_MS) {
                this.commit(
                    current,
                    id,
                    failed(
                        'This occurrence was missed and was not replayed. Review the calendar if it is still needed.'
                    ),
                    now,
                    { timing, ran: false }
                );
                return;
            }
            if (current.kind === 'reminder') {
                this.commit(
                    current,
                    id,
                    {
                        status: 'ok',
                        changed: true,
                        requiresAttention: false,
                        summary: current.prompt
                    },
                    now,
                    { timing }
                );
                return;
            }
            if (this.supervisor.isBusy()) return false;
            withAttentionStore(this.home, (store) => store.beginOccurrence(id));
            runModel = true;
            return false;
        });
        if (!runModel) return;

        let outcome: TaskOutcome;
        try {
            const limits =
                task.kind === 'agent'
                    ? ' This is a tool-free analysis; do not claim live facts, checks or actions without evidence in the directive.'
                    : '';
            const prompt = `[SYSTEM: Run this scheduled task non-interactively. Do not send messages or take consequential actions.${limits} Return exactly one JSON object: {"status":"ok|warning|error","changed":boolean,"requiresAttention":boolean,"summary":"concise verified result"}. Report error when the requested outcome cannot be verified.]\n\nTask Directive: ${task.prompt}`;
            const result =
                task.kind === 'agent'
                    ? await this.supervisor.executeWorkerEvent(prompt)
                    : await this.supervisor.executeTask(prompt, {
                          allowNotifications: false,
                          allowMemoryWrites: false
                      });
            outcome = parseTaskOutcome(result);
        } catch (error) {
            if (
                error instanceof ExecutionBusyError ||
                (error instanceof Error && error.message === 'Supervisor is busy')
            ) {
                withAttentionStore(this.home, (store) => store.deferOccurrence(id));
                return;
            }
            outcome = failed(`Scheduled task failed: ${safeError(error)}`);
        }
        const projected = await this.taskStore.updateTask(task.id, (current) => {
            if (!current.enabled || occurrenceId(current) !== id) return false;
            const finishedAt = new Date(Math.max(now.getTime(), Date.now()));
            this.commit(current, id, outcome, finishedAt, {
                timing: scheduleFor(current, finishedAt)
            });
        });
        if (!projected) {
            withAttentionStore(this.home, (store) =>
                store.settleOccurrence(id, {
                    task: null,
                    superseded: true,
                    outcome: { ...outcome, summary: DLPService.scrubTextOrJson(outcome.summary) }
                })
            );
        }
    }

    private commit(
        task: Task,
        id: string,
        outcome: TaskOutcome,
        now: Date,
        options: { timing: ReturnType<typeof scheduleFor>; ran?: false } | { pause: true }
    ): void {
        const summary = DLPService.scrubTextOrJson(outcome.summary);
        const timing = 'timing' in options ? options.timing : undefined;
        const fingerprint = createHash('sha256')
            .update(JSON.stringify({ status: outcome.status, summary }))
            .digest('hex');
        const projection: TaskProjection = {
            enabled: timing?.recurring ?? false,
            nextRun: timing?.recurring ? timing.nextRun : task.nextRun,
            lastRun:
                'timing' in options && options.ran !== false ? now.toISOString() : task.lastRun,
            failedCount: outcome.status === 'error' ? task.failedCount + 1 : 0,
            lastOutcomeFingerprint: fingerprint
        };
        const shouldNotice =
            task.mode === 'notify' ||
            task.mode === 'digest' ||
            (task.mode === 'on-failure' && outcome.status === 'error') ||
            (task.mode === 'on-change' &&
                outcome.changed &&
                task.lastOutcomeFingerprint !== fingerprint) ||
            (task.mode === 'action-required' &&
                (outcome.requiresAttention || outcome.status !== 'ok'));
        const destination = attentionDestination(this.config);
        const digest = task.mode === 'digest';
        const notice: AttentionNotice = {
            id,
            title: task.title,
            detail: summary,
            at: now.toISOString(),
            destination,
            digest,
            availableAt: digest ? nextDigestAt(now) : undefined,
            task: { id: task.id, revision: taskRevision(task) }
        };
        // Task JSON is a compatibility projection. A failure writing it cannot lose the
        // outcome/outbox or cause another agent run; the next scan reapplies the projection.
        withAttentionStore(this.home, (store) =>
            store.transaction(() => {
                store.settleOccurrence(id, {
                    task: projection,
                    outcome: { ...outcome, summary },
                    reminder:
                        task.kind === 'reminder' &&
                        task.mode === 'notify' &&
                        outcome.status === 'ok' &&
                        Boolean(projection.lastRun)
                });
                if (shouldNotice) store.addNotice(notice);
            })
        );
        Object.assign(task, projection);
    }

    private async importLegacyDigest(now: Date): Promise<void> {
        const id = 'legacy-task-digest';
        if (withAttentionStore(this.home, (store) => store.getState(id))) return;
        const entries = await this.digestStore.getDueEntries(now);
        if (!entries.length) return;
        withAttentionStore(this.home, (store) =>
            store.transaction(() => {
                for (const [index, detail] of entries.entries()) {
                    store.addNotice({
                        id: `${id}:${index}`,
                        title: 'Scheduled task',
                        detail,
                        at: now.toISOString(),
                        digest: true
                    });
                }
                store.setState(id, true);
            })
        );
    }

    private dispatch(clockFloor: Date): void {
        if (this.stopped || this.dispatching) return;
        this.dispatching = true;
        void (async () => {
            await drainAttentionOutbox(
                this.home,
                async (destination, content) => {
                    if (
                        attentionDestination(this.config) !== destination ||
                        !this.channelManager.hasChannel(destination)
                    ) {
                        throw new DeliveryNotSentError(
                            'Explicit notification route is unavailable'
                        );
                    }
                    await this.channelManager.notifyTo(destination, content);
                },
                async () =>
                    new Map(
                        (await this.taskStore.loadTasks()).map((task) => [
                            task.id,
                            taskRevision(task)
                        ])
                    ),
                () => new Date(Math.max(clockFloor.getTime(), Date.now()))
            );
        })()
            .catch((error: unknown) =>
                logger.warn(`Cron outbox dispatch failed: ${safeError(error)}`)
            )
            .finally(() => {
                this.dispatching = false;
            });
    }
}

export function parseTaskOutcome(result: string): TaskOutcome {
    const input = result
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '');
    try {
        return TaskOutcomeSchema.parse(JSON.parse(input));
    } catch {
        return failed(
            'Scheduled task did not return a valid outcome. Check its configuration and logs.'
        );
    }
}

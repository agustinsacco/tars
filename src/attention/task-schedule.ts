import { createHash } from 'node:crypto';

import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

import type { Task } from '../types/index.js';

const FixedInstant = z.string().datetime({ offset: true });

export function calculateTaskSchedule(
    schedule: string,
    now: Date,
    zone?: string
): { nextRun: string; recurring: boolean } {
    const instant = FixedInstant.safeParse(schedule);
    if (instant.success) return { nextRun: new Date(instant.data).toISOString(), recurring: false };
    // The parser accepts bare words and partial fields; the API only admits full cron expressions.
    if (!/^@[a-z]+$/.test(schedule) && ![5, 6].includes(schedule.trim().split(/\s+/).length)) {
        throw new Error('Schedule must be a cron expression or an ISO timestamp with a time zone');
    }
    try {
        const nextRun = CronExpressionParser.parse(schedule, { currentDate: now, tz: zone })
            .next()
            .toISOString();
        if (nextRun) return { nextRun, recurring: true };
    } catch {
        // Invalid or exhausted cron expressions must not fall back to a guessed run.
    }
    throw new Error('Schedule must be a cron expression or an ISO timestamp with a time zone');
}

export function taskRevision(task: Task): string {
    return createHash('sha256')
        .update(
            JSON.stringify([
                task.createdAt,
                task.updatedAt,
                task.title,
                task.prompt,
                task.schedule,
                task.zone,
                task.mode,
                task.kind,
                task.monitorScript
            ])
        )
        .digest('hex');
}

export function occurrenceId(task: Task): string {
    return `task:${createHash('sha256')
        .update(JSON.stringify([task.id, taskRevision(task), task.nextRun]))
        .digest('hex')}`;
}

export function nextDigestAt(now: Date): string {
    const next = new Date(now);
    next.setHours(9, 0, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    return next.toISOString();
}

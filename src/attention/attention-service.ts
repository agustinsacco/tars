import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { z } from 'zod';

import { resolveMemoryMode } from '../memory/ledger-bridge.js';
import { MemoryKind, openMemoryLedger } from '../memory/ledger.js';
import { TaskFileStore } from '../supervisor/task-file-store.js';
import type { Task } from '../types/index.js';
import {
    type AttentionItem,
    type AttentionQuietHours,
    withAttentionStore
} from './attention-store.js';
import { calculateTaskSchedule, taskRevision } from './task-schedule.js';

const CalendarInput = z
    .object({
        title: z.string().trim().min(1).max(200),
        prompt: z.string().trim().min(1).max(8_000),
        schedule: z.string().trim().min(1).max(200),
        kind: z.enum(['reminder', 'agent']).optional(),
        mode: z.enum(['notify', 'silent', 'on-failure', 'on-change', 'action-required', 'digest'])
    })
    .strict();
const CalendarPatch = CalendarInput.partial().extend({ enabled: z.boolean().optional() });
const InboxActionInput = z.object({ action: z.enum(['approve', 'decline', 'dismiss']) }).strict();
const QuietHoursInput = z
    .object({ enabled: z.boolean(), zone: z.string().min(1).optional() })
    .strict();
const AttentionItemInput = z
    .object({
        id: z.string().min(1).max(200),
        title: z.string().trim().min(1).max(200),
        detail: z.string().trim().min(1).max(8_000),
        at: z.string().datetime(),
        requiresApproval: z.boolean().optional(),
        expiresAt: z.string().datetime().optional()
    })
    .strict();

function calendarTask(task: Task) {
    const {
        id,
        title,
        prompt,
        schedule,
        nextRun,
        mode,
        kind,
        enabled,
        zone,
        lastRun,
        failedCount
    } = task;
    return {
        id,
        title,
        prompt,
        schedule,
        nextRun,
        mode,
        kind: kind ?? 'agent',
        zone,
        lastRun,
        failedCount,
        enabled
    };
}

export function getAttentionQuietHours(home: string): AttentionQuietHours {
    return withAttentionStore(home, (store) =>
        QuietHoursInput.parse(store.getState('quietHours') ?? { enabled: false })
    );
}

/** The app toggle applies to optional proactive nudges, not deterministic reminders in Inbox. */
export function setAttentionQuietHours(home: string, settings: AttentionQuietHours): void {
    const parsed = QuietHoursInput.parse(settings);
    if (parsed.zone) new Intl.DateTimeFormat('en', { timeZone: parsed.zone });
    withAttentionStore(home, (store) => store.setState('quietHours', parsed));
}

/** Records a host-produced item. Approving it is a receipt, except for a waiting Dream item. */
export function putAttentionItem(home: string, item: AttentionItem): void {
    const parsed = AttentionItemInput.parse(item);
    withAttentionStore(home, (store) => store.transaction(() => store.addNotice(parsed)));
}

function decodeId(segment: string): string {
    const id = decodeURIComponent(segment);
    if (!id || id.includes('/') || id.length > 200) throw new Error('Invalid item ID');
    return id;
}

const DreamTitle = /^Dream (fact|decision|lesson|skill|commitment): (.+)$/su;

/**
 * Dreaming ended in favor of saving what the owner types. Its suggestions still wait in Inbox, and
 * approving one makes it a memory.
 */
function saveDreamMemory(home: string, id: string, now: Date): void {
    const item = withAttentionStore(home, (store) => store.listInbox(now)).find(
        (candidate) => candidate.id === id
    );
    const title = item?.actions.includes('approve') && DreamTitle.exec(item.title);
    // Not open any more: the store gives the owner the reason.
    if (!item || !title || resolveMemoryMode(home).kind !== 'ledger') return;
    const [, kind, name] = title;
    const [detail] = item.detail.split('\n\nEvidence: ');
    openMemoryLedger(home).remember(
        { principal: 'owner', label: 'inbox' },
        {
            // The ledger has no kind for a skill or a commitment.
            kind:
                kind === 'skill'
                    ? 'lesson'
                    : kind === 'commitment'
                      ? 'fact'
                      : MemoryKind.parse(kind),
            value: `${name}: ${detail}`,
            evidence: [{ origin: 'conversation', locator: id, observedAt: item.at }]
        }
    );
}

export async function handleAttention(
    home: string,
    method: string,
    pathname: string,
    body: unknown
): Promise<unknown> {
    const now = new Date();
    const tasks = new TaskFileStore(path.join(home, 'data', 'tasks.json'));
    if (pathname === '/v2/inbox' && method === 'GET') {
        // A broken task projection must not hide independent Pulse and review items.
        const calendar = await tasks.loadTasks().catch(() => undefined);
        const revisions =
            calendar && new Map(calendar.map((task) => [task.id, taskRevision(task)]));
        return { items: withAttentionStore(home, (store) => store.listInbox(now, revisions)) };
    }
    const inboxItem = /^\/v2\/inbox\/([^/]+)$/.exec(pathname);
    if (inboxItem && method === 'POST') {
        const { action } = InboxActionInput.parse(body);
        const id = decodeId(inboxItem[1]);
        // Save first: an approval that could not be kept must stay open.
        if (action === 'approve' && id.startsWith('dream:')) saveDreamMemory(home, id, now);
        return withAttentionStore(home, (store) => store.actOnInbox(id, action, now));
    }

    if (pathname === '/v2/calendar') {
        if (method === 'GET') {
            return {
                tasks: (await tasks.loadTasks())
                    .sort((a, b) => a.nextRun.localeCompare(b.nextRun))
                    .map(calendarTask)
            };
        }
        if (method === 'POST') {
            const input = CalendarInput.parse(body);
            const zone =
                getAttentionQuietHours(home).zone ??
                Intl.DateTimeFormat().resolvedOptions().timeZone;
            const timing = calculateTaskSchedule(input.schedule, now, zone);
            if (!timing.recurring && timing.nextRun <= now.toISOString())
                throw new Error('Choose a future reminder time');
            const task: Task = {
                ...input,
                id: randomUUID(),
                kind: input.kind ?? 'reminder',
                zone,
                source: 'user',
                nextRun: timing.nextRun,
                enabled: true,
                failedCount: 0,
                createdAt: now.toISOString(),
                updatedAt: now.toISOString()
            };
            await tasks.addTask(task);
            return calendarTask(task);
        }
    }
    const calendarItem = /^\/v2\/calendar\/([^/]+)$/.exec(pathname);
    if (calendarItem) {
        const id = decodeId(calendarItem[1]);
        if (method === 'PATCH') {
            const updates = CalendarPatch.parse(body);
            const task = await tasks.updateTask(id, (current) => {
                if (
                    !Object.keys(updates).some(
                        (key) => Reflect.get(updates, key) !== Reflect.get(current, key)
                    )
                )
                    return;
                if (updates.schedule !== undefined || updates.enabled === true) {
                    const timing = calculateTaskSchedule(
                        updates.schedule ?? current.schedule,
                        now,
                        current.zone
                    );
                    if (!timing.recurring && timing.nextRun <= now.toISOString())
                        throw new Error('Choose a future reminder time');
                    current.nextRun = timing.nextRun;
                }
                if (
                    updates.schedule !== undefined ||
                    updates.prompt !== undefined ||
                    updates.kind !== undefined
                ) {
                    current.lastOutcomeFingerprint = undefined;
                    current.failedCount = 0;
                }
                Object.assign(current, updates, {
                    updatedAt: new Date(
                        Math.max(now.getTime(), Date.parse(current.updatedAt) + 1)
                    ).toISOString()
                });
            });
            if (!task) throw new Error('Unknown calendar task');
            return calendarTask(task);
        }
        if (method === 'DELETE') {
            if (!(await tasks.deleteTask(id))) throw new Error('Unknown calendar task');
            return { id, deleted: true };
        }
    }
    throw new Error('Unknown attention operation');
}

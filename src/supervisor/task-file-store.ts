import { randomUUID } from 'crypto';
import type { Stats } from 'fs';
import fs, { type FileHandle } from 'fs/promises';
import path from 'path';

import { z } from 'zod';

import { type Task } from '../types/index.js';

const TaskSchema: z.ZodType<Task> = z.object({
    id: z.string().min(1),
    title: z.string().min(1),
    prompt: z.string().min(1),
    schedule: z.string().min(1),
    kind: z.enum(['reminder', 'agent']).optional(),
    zone: z.string().min(1).optional(),
    nextRun: z.string().datetime(),
    lastRun: z.string().datetime().optional(),
    enabled: z.boolean(),
    mode: z.enum(['notify', 'silent', 'on-failure', 'on-change', 'action-required', 'digest']),
    source: z.enum(['user', 'system']),
    failedCount: z.number().int().nonnegative(),
    lastOutcomeFingerprint: z.string().length(64).optional(),
    monitorScript: z.string().min(1).max(4_000).optional(),
    lastMonitorHash: z.string().length(64).optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime()
});

const TasksSchema = z.array(TaskSchema);
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 30_000;
const LockOwnerSchema = z.object({
    token: z.string().uuid(),
    pid: z.number().int().positive(),
    createdAt: z.number().int().nonnegative()
});

type LockOwner = z.infer<typeof LockOwnerSchema>;

interface AcquiredLock {
    readonly handle: FileHandle;
    readonly token: string;
}

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    const code = Reflect.get(error, 'code');
    return typeof code === 'string' ? code : undefined;
}

function isProcessAlive(owner: LockOwner): boolean {
    try {
        process.kill(owner.pid, 0);
        return true;
    } catch (error: unknown) {
        return getErrorCode(error) !== 'ESRCH';
    }
}

function parseLockOwner(contents: string): LockOwner | null {
    const lines = contents.trimEnd().split(/\r?\n/);
    if (lines.length !== 3) return null;

    const owner = LockOwnerSchema.safeParse({
        token: lines[0],
        pid: Number(lines[1]),
        createdAt: Number(lines[2])
    });
    return owner.success ? owner.data : null;
}

function statsMatch(first: Stats, second: Stats): boolean {
    return (
        first.dev === second.dev &&
        first.ino === second.ino &&
        first.mtimeMs === second.mtimeMs &&
        first.size === second.size
    );
}

async function wait(milliseconds: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

export class TaskFileStore {
    private readonly lockPath: string;

    constructor(private readonly filePath: string) {
        this.lockPath = `${filePath}.lock`;
    }

    public async loadTasks(): Promise<Task[]> {
        try {
            const data = await fs.readFile(this.filePath, 'utf-8');
            const parsed: unknown = JSON.parse(data);
            return TasksSchema.parse(parsed);
        } catch (error: unknown) {
            if (getErrorCode(error) === 'ENOENT') return [];
            throw error;
        }
    }

    public async updateTask(
        id: string,
        update: (task: Task) => void | boolean | Promise<void | boolean>
    ): Promise<Task | null> {
        return this.mutate(async (tasks) => {
            const task = tasks.find((candidate) => candidate.id === id);
            if (!task || (await update(task)) === false) return null;
            await this.saveTasks(TasksSchema.parse(tasks));
            return task;
        });
    }

    public async addTask(task: Task): Promise<void> {
        await this.mutate(async (tasks) => {
            await this.saveTasks(TasksSchema.parse([...tasks, task]));
        });
    }

    /** Coalesce near-simultaneous speech retries under the same lock as calendar edits. */
    public async addSpokenReminder(task: Task, signal: AbortSignal): Promise<Task> {
        return this.mutate(async (tasks) => {
            signal.throwIfAborted();
            const existing = tasks.find(
                (t) =>
                    t.id === task.id ||
                    (t.enabled &&
                        t.kind === 'reminder' &&
                        t.mode === 'notify' &&
                        t.title === task.title &&
                        Math.abs(Date.parse(t.nextRun) - Date.parse(task.nextRun)) < 30000 &&
                        Math.abs(Date.parse(t.createdAt) - Date.parse(task.createdAt)) < 30000)
            );
            if (existing) return existing;
            await this.saveTasks(TasksSchema.parse([...tasks, task]));
            return task;
        });
    }

    /** Resolve speech against the same snapshot we update. Never resume legacy jobs or scripts. */
    public async setNamedReminderEnabled(
        title: string,
        enabled: boolean,
        signal: AbortSignal,
        next: (task: Readonly<Task>) => string | undefined
    ): Promise<'changed' | 'unchanged' | 'missing' | 'ambiguous' | 'expired'> {
        return this.mutate(async (tasks) => {
            signal.throwIfAborted();
            const matches = tasks.filter(
                (t) =>
                    t.source === 'user' &&
                    t.kind === 'reminder' &&
                    t.mode === 'notify' &&
                    !t.monitorScript &&
                    t.title.trim().toLowerCase() === title.trim().toLowerCase()
            );
            if (!matches.length) return 'missing' as const;
            if (matches.length !== 1) return 'ambiguous' as const;
            const task = matches[0];
            if (task.enabled === enabled) return 'unchanged' as const;
            if (enabled) {
                const when = next(task);
                if (!when) return 'expired' as const;
                task.nextRun = when;
            }
            task.enabled = enabled;
            task.updatedAt = new Date(
                Math.max(Date.now(), Date.parse(task.updatedAt) + 1)
            ).toISOString();
            await this.saveTasks(TasksSchema.parse(tasks));
            return 'changed' as const;
        });
    }

    public async deleteTask(id: string): Promise<boolean> {
        return this.mutate(async (tasks) => {
            const remaining = tasks.filter((task) => task.id !== id);
            if (remaining.length === tasks.length) return false;
            await this.saveTasks(remaining);
            return true;
        });
    }

    private async mutate<T>(operation: (tasks: Task[]) => T | Promise<T>): Promise<T> {
        const lock = await this.acquireLock();
        try {
            return await operation(await this.loadTasks());
        } finally {
            await this.releaseLock(lock);
        }
    }

    private async acquireLock(): Promise<AcquiredLock> {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        const deadline = Date.now() + LOCK_TIMEOUT_MS;

        while (Date.now() < deadline) {
            try {
                const handle = await fs.open(this.lockPath, 'wx', 0o600);
                const token = randomUUID();
                try {
                    await handle.writeFile(`${token}\n${process.pid}\n${Date.now()}\n`, 'utf-8');
                    return { handle, token };
                } catch (error: unknown) {
                    await handle.close().catch(() => undefined);
                    await fs.unlink(this.lockPath).catch(() => undefined);
                    throw error;
                }
            } catch (error: unknown) {
                if (getErrorCode(error) !== 'EEXIST') throw error;
                await this.removeStaleLock();
                await wait(25);
            }
        }

        throw new Error('Timed out waiting for the task store lock');
    }

    private async releaseLock(lock: AcquiredLock): Promise<void> {
        await lock.handle.close();
        try {
            const currentToken = (await fs.readFile(this.lockPath, 'utf-8')).split('\n')[0];
            if (currentToken === lock.token) await fs.unlink(this.lockPath);
        } catch (error: unknown) {
            if (getErrorCode(error) !== 'ENOENT') throw error;
        }
    }

    private async removeStaleLock(): Promise<void> {
        try {
            const initialStats = await fs.lstat(this.lockPath);
            if (Date.now() - initialStats.mtimeMs <= STALE_LOCK_MS) return;

            const owner =
                initialStats.isFile() && !initialStats.isSymbolicLink()
                    ? parseLockOwner(await fs.readFile(this.lockPath, 'utf-8'))
                    : null;
            if (owner && isProcessAlive(owner)) return;

            const currentStats = await fs.lstat(this.lockPath);
            if (statsMatch(initialStats, currentStats)) await fs.unlink(this.lockPath);
        } catch (error: unknown) {
            if (getErrorCode(error) !== 'ENOENT') throw error;
        }
    }

    private async saveTasks(tasks: readonly Task[]): Promise<void> {
        const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
        try {
            const file = await fs.open(tempPath, 'wx', 0o600);
            try {
                await file.writeFile(JSON.stringify(tasks, null, 2), 'utf-8');
                await file.sync();
            } finally {
                await file.close();
            }
            await fs.rename(tempPath, this.filePath);
            const directory = await fs.open(path.dirname(this.filePath), 'r');
            try {
                await directory.sync();
            } finally {
                await directory.close();
            }
        } catch (error: unknown) {
            await fs.unlink(tempPath).catch(() => undefined);
            throw error;
        }
    }
}

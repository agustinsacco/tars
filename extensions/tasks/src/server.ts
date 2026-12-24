import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { TaskStore, type Task } from './store.js';
import { v4 as uuidv4 } from 'uuid';
import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

const ManageTaskInputSchema = z
    .object({
        action: z.enum(['create', 'list', 'delete', 'toggle', 'modify']),
        id: z.string().min(1).optional(),
        title: z.string().min(1).optional(),
        prompt: z.string().min(1).optional(),
        schedule: z.string().min(1).optional(),
        enabled: z.boolean().optional(),
        mode: z
            .enum(['notify', 'silent', 'on-failure', 'on-change', 'action-required', 'digest'])
            .optional(),
        kind: z.enum(['reminder', 'agent']).optional(),
        monitorScript: z.string().max(4_000).optional(),
        enabledOnly: z.boolean().default(false)
    })
    .strict()
    .superRefine((input, context) => {
        if (input.action === 'create' && input.mode === undefined) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                message:
                    'mode is required when creating a task. Use notify for reminders, on-failure for maintenance, on-change for monitors, action-required for alerts, digest for routine reports, or silent for internal-only work.',
                path: ['mode']
            });
        }
        const intent = `${input.title ?? ''}\n${input.prompt ?? ''}`;
        if (
            input.action === 'create' &&
            input.mode === 'silent' &&
            /\b(remind|notify|alert|tell me|discord)\b/i.test(intent)
        ) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                message:
                    'A reminder or alert cannot use silent delivery. Choose notify, on-change, action-required, or digest.',
                path: ['mode']
            });
        }
    });

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isReminderIntent(text: string): boolean {
    return /\b(remind|notify|alert|tell me|send (?:me|a).*message|discord)\b/i.test(text);
}

function nextRunFor(schedule: string, kind?: Task['kind'], zone?: string): string {
    const value = schedule.trim();
    const date = new Date(value);
    if (kind && z.string().datetime({ offset: true }).safeParse(value).success) {
        if (date <= new Date()) throw new Error('Choose a future reminder time.');
        return date.toISOString();
    }
    if (!kind || /^@[a-z]+$/.test(value) || [5, 6].includes(value.split(/\s+/).length)) {
        try {
            const next = CronExpressionParser.parse(value, { tz: zone }).next().toISOString();
            if (next) return next;
        } catch {
            if (!kind && value.includes('-') && Number.isFinite(date.getTime()))
                return date.toISOString();
        }
    }
    throw new Error(
        'Schedule must be a valid cron expression or an ISO timestamp with a time zone.'
    );
}

const store = new TaskStore();
const server = new Server(
    {
        name: 'tars-tasks',
        version: '1.0.0'
    },
    {
        capabilities: {
            tools: {}
        }
    }
);

/**
 * Tool Definitions
 */
server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
        tools: [
            {
                name: 'manage_tasks',
                description:
                    'Manage scheduled tasks. Supports creating, listing, modifying, toggling, and deleting tasks.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['create', 'list', 'delete', 'toggle', 'modify'],
                            description: 'The task management operation to perform'
                        },
                        id: {
                            type: 'string',
                            description: 'Task ID. Required for delete, toggle, and modify actions.'
                        },
                        title: {
                            type: 'string',
                            description: 'Task title. Required for create.'
                        },
                        prompt: {
                            type: 'string',
                            description:
                                'The prompt instructions for Tars to execute on schedule. Required for create.'
                        },
                        schedule: {
                            type: 'string',
                            description:
                                'Cron expression or ISO date/time string. Required for create.'
                        },
                        enabled: {
                            type: 'boolean',
                            description: 'Whether the task is enabled. Required for toggle.'
                        },
                        mode: {
                            type: 'string',
                            enum: [
                                'notify',
                                'silent',
                                'on-failure',
                                'on-change',
                                'action-required',
                                'digest'
                            ],
                            description:
                                'Required for create. notify always delivers; on-failure only reports failures; on-change reports changed outcomes; action-required reports only actionable outcomes; digest batches routine reports; silent never delivers.'
                        },
                        kind: {
                            type: 'string',
                            enum: ['reminder', 'agent'],
                            description:
                                'reminder delivers the prompt text itself at that time, with no model. agent, the default, runs the prompt with your tools and skills; you cannot message the owner from it, so its result is reported according to mode.'
                        },
                        monitorScript: {
                            type: 'string',
                            description:
                                'Optional check script for create or modify: a shell command that runs before each scheduled agent turn. When its output is the same as last time, the turn is skipped and no tokens are spent. Use it for cheap change detection, e.g. `curl -s https://example.com/status`. An empty string on modify removes it.'
                        },
                        enabledOnly: {
                            type: 'boolean',
                            default: false,
                            description: 'When action is list, filter to enabled tasks only.'
                        }
                    },
                    required: ['action']
                }
            }
        ]
    };
});

/**
 * Tool Handlers
 */
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
        if (name !== 'manage_tasks') {
            throw new Error(`Unknown tool: ${name}`);
        }

        const {
            action,
            id,
            title,
            prompt,
            schedule,
            enabled,
            mode,
            kind,
            monitorScript,
            enabledOnly
        } = ManageTaskInputSchema.parse(args);

        switch (action) {
            case 'create': {
                if (!title || !prompt || !schedule) {
                    throw new Error('title, prompt, and schedule are required for create action.');
                }

                const nextRun = nextRunFor(schedule, kind);

                const task: Task = {
                    id: uuidv4(),
                    title,
                    prompt,
                    schedule,
                    nextRun,
                    enabled: true,
                    mode: mode ?? 'silent',
                    source: 'user',
                    failedCount: 0,
                    ...(kind ? { kind } : {}),
                    ...(monitorScript ? { monitorScript } : {}),
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString()
                };

                await store.addTask(task);
                return {
                    content: [
                        {
                            type: 'text',
                            text: `✅ Task created: ${task.title} (ID: ${task.id})\nNext run: ${task.nextRun}\nDelivery: ${task.mode}`
                        }
                    ]
                };
            }

            case 'list': {
                const tasks = await store.loadTasks();
                const filtered = enabledOnly ? tasks.filter((t) => t.enabled) : tasks;

                if (filtered.length === 0) {
                    return { content: [{ type: 'text', text: 'No tasks found.' }] };
                }

                const text = filtered
                    .map((t) => {
                        const status = t.enabled ? 'ON' : 'OFF';
                        let info = `- [${status}] **${t.title}** (\`${t.id}\`)\n  Schedule: \`${t.schedule}\`\n  Next run: ${t.nextRun}\n  Delivery: ${t.mode}`;
                        if (t.failedCount > 0) {
                            info += `\n  ⚠️ Failures: ${t.failedCount}`;
                        }
                        if (t.lastRun) {
                            info += `\n  Last run: ${t.lastRun}`;
                        }
                        if (t.monitorScript)
                            info += `\n  Runs only when this check script finds a change: \`${t.monitorScript}\``;
                        return info;
                    })
                    .join('\n\n');

                return { content: [{ type: 'text', text }] };
            }

            case 'delete': {
                if (!id) throw new Error('Task ID is required for delete action.');
                const success = await store.deleteTask(id);
                return {
                    content: [
                        {
                            type: 'text',
                            text: success ? `✅ Task ${id} deleted.` : `❌ Task ${id} not found.`
                        }
                    ]
                };
            }

            case 'toggle': {
                if (!id || enabled === undefined) {
                    throw new Error('Task ID and enabled boolean are required for toggle action.');
                }
                const existing = (await store.loadTasks()).find((task) => task.id === id);
                // Continue from the next time, not from a run missed while the task was off.
                const isOverdue = existing && Date.parse(existing.nextRun) <= Date.now();
                const task = await store.updateTask(id, {
                    enabled,
                    ...(enabled &&
                        isOverdue && {
                            nextRun: nextRunFor(existing.schedule, existing.kind, existing.zone)
                        })
                });
                return {
                    content: [
                        {
                            type: 'text',
                            text: task
                                ? `✅ Task "${task.title}" is now ${enabled ? 'enabled' : 'disabled'}.`
                                : `❌ Task ${id} not found.`
                        }
                    ]
                };
            }

            case 'modify': {
                if (!id) throw new Error('Task ID is required for modify action.');
                const existing = (await store.loadTasks()).find((task) => task.id === id);
                if (!existing) throw new Error(`Task ${id} not found.`);
                const resultingIntent = `${title ?? existing.title}\n${prompt ?? existing.prompt}`;
                if ((mode ?? existing.mode) === 'silent' && isReminderIntent(resultingIntent)) {
                    throw new Error(
                        'A reminder or alert cannot use silent delivery. Choose notify, on-change, action-required, or digest.'
                    );
                }
                const updates: Partial<Task> = {};
                if (title) updates.title = title;
                if (prompt) updates.prompt = prompt;
                if (mode) updates.mode = mode;
                if (kind) updates.kind = kind;
                if (monitorScript !== undefined) {
                    updates.monitorScript = monitorScript || undefined;
                    // The new script starts without a last result to compare with.
                    updates.lastMonitorHash = undefined;
                }
                if (schedule) updates.schedule = schedule;
                if (schedule || kind)
                    updates.nextRun = nextRunFor(
                        schedule ?? existing.schedule,
                        kind ?? existing.kind,
                        existing.zone
                    );

                const task = await store.updateTask(id, updates);
                return {
                    content: [
                        {
                            type: 'text',
                            text: task
                                ? `✅ Task "${task.title}" updated.`
                                : `❌ Task ${id} not found.`
                        }
                    ]
                };
            }

            default:
                throw new Error(`Unknown action: ${action}`);
        }
    } catch (error: unknown) {
        return {
            content: [{ type: 'text', text: `❌ Error: ${getErrorMessage(error)}` }],
            isError: true
        };
    }
});

/**
 * Start Server
 */
async function main(): Promise<void> {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('Tars Tasks MCP Server running on stdio');
}

main().catch((error) => {
    console.error('Server error:', error);
    process.exit(1);
});

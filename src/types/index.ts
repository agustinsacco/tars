/**
 * Core types for the Tars system
 */

export interface Task {
    id: string;
    title: string;
    prompt: string;
    schedule: string; // Cron or ISO date
    kind?: 'reminder' | 'agent'; // Absent on legacy agent tasks
    zone?: string; // Absent on schedules using the legacy host-local time zone
    nextRun: string; // ISO date
    lastRun?: string; // ISO date
    enabled: boolean;
    mode: TaskNotificationMode;
    source: 'user' | 'system';
    failedCount: number;
    lastOutcomeFingerprint?: string;
    /** Preserved for inventory; schedules carrying an arbitrary script are blocked. */
    monitorScript?: string;
    lastMonitorHash?: string;
    createdAt: string; // ISO date
    updatedAt: string; // ISO date
}

export type TaskNotificationMode =
    'silent' | 'notify' | 'on-failure' | 'on-change' | 'action-required' | 'digest';

export interface SessionMetadata {
    id: string;
    startTime: string;
    lastActive: string;
    tokenCount: number;
    interactionCount: number;
}

export interface AttachmentContext {
    path: string;
    mimeType: string;
}

export interface TarsEvent {
    type:
        'tool_call' | 'tool_response' | 'text' | 'image' | 'error' | 'done' | 'thought' | 'status';
    content?: string;
    toolName?: string;
    toolArgs?: unknown;
    toolId?: string;
    callId?: string;
    /** On tool_response: the call failed or was blocked. */
    isError?: boolean;
    imagePath?: string;
    error?: string;
    role?: 'user' | 'assistant' | 'system';
    usageStats?: UsageStats;
    sessionId?: string;
    status?: string;
}

export interface UsageStats {
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    lastInputTokens?: number;
    lastOutputTokens?: number;
}

export type TarsOutputHandler = (event: TarsEvent) => unknown | Promise<unknown>;

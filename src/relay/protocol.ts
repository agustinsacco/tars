import { z } from 'zod';

/**
 * Lane relay wire protocol v1.
 *
 * A Phosphor lane on any paired host sends a message to Tars on the owner's behalf by running
 * `tars relay <op>` on the Tars host (through `phosphor machine exec`). The CLI speaks this
 * protocol to an owner-only Unix socket served by the supervisor. Messages are sent BY THE OWNER
 * THROUGH AN AGENT: provenance is a first-class field, never parsed out of text, and never the
 * owner's own identity.
 *
 * This is intentionally separate from the worker broker protocol (`src/workers/protocol.ts`):
 * worker traffic is untrusted evidence, relay traffic carries delegated owner authority.
 */
export const RELAY_PROTOCOL_VERSION = 1;

export const RelayLimits = {
    /** Max bytes of one request or response frame on the socket. */
    frameBytes: 64 * 1024,
    /** Max UTF-8 bytes of message text. Fits Phosphor's env transport (14 x 500 bytes). */
    textBytes: 7000,
    /** Max bytes the CLI prints. Phosphor keeps a 2 KiB head + 4 KiB tail of exec output. */
    outputBytes: 5500,
    /** Max bytes of one stored reply item; longer replies are split into parts. */
    itemBytes: 4000,
    /** Max page size in items. */
    pageItems: 20,
    /** Delegation hop limit, enforced by the server. */
    maxHops: 3,
    /** Mirror Phosphor's default lineage depth limit. */
    maxLineage: 2,
    /** Max entries in the via chain. */
    maxVia: 8,
    /** Max wait time. Below Phosphor's 1800 s exec ceiling. */
    maxWaitMs: 1_700_000,
    /** Queue: undispatched messages across all hosts, and per host. */
    maxQueued: 8,
    maxQueuedPerHost: 3,
    /** Sliding one-hour rate limits. */
    perHostPerHour: 20,
    globalPerHour: 40
} as const;

export const RelayErrorCode = z.enum([
    'bad_request',
    'disabled',
    'unavailable',
    'rejected_rate',
    'rejected_queue',
    'rejected_hops',
    'rejected_lineage',
    'rejected_loop',
    'rejected_host',
    'conflict',
    'not_found',
    'not_cancelable',
    'internal'
]);
export type RelayErrorCode = z.infer<typeof RelayErrorCode>;

/** Typed error thrown by relay components; the server maps it to `{ok:false, code}`. */
export class RelayError extends Error {
    constructor(
        readonly code: RelayErrorCode,
        message: string
    ) {
        super(message);
        this.name = 'RelayError';
    }
}

const Id = z.string().uuid();
const HostName = z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const LaneRef = z
    .string()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9:/._-]+$/);

/** Caller-asserted origin. Tars cannot verify these fields; `asserted` records that fact. */
export const Origin = z
    .object({
        kind: z.literal('agent_for_owner'),
        host: HostName,
        laneRef: LaneRef,
        sessionId: z.string().min(1).max(128).optional(),
        agent: z
            .string()
            .min(1)
            .max(64)
            .regex(/^[^\n\r<>[\]]+$/)
            .optional(),
        lineage: z.number().int().min(0).max(100).optional(),
        unattended: z.boolean().optional(),
        asserted: z.literal(true)
    })
    .strict();
export type Origin = z.infer<typeof Origin>;

const Text = z
    .string()
    .refine((s) => s.trim().length > 0, 'Text required')
    .refine((s) => Buffer.byteLength(s, 'utf8') <= RelayLimits.textBytes, 'Text too large');

export const MessageKind = z.enum(['task', 'note']);
export const MessageState = z.enum([
    'submitted',
    'working',
    'completed',
    'failed',
    'interrupted',
    'rejected',
    'canceled'
]);
export type MessageState = z.infer<typeof MessageState>;
export const TERMINAL_STATES: readonly MessageState[] = [
    'completed',
    'failed',
    'interrupted',
    'rejected',
    'canceled'
];

/** Allowed state transitions. Terminal states are final. */
export const STATE_TRANSITIONS: Record<MessageState, readonly MessageState[]> = {
    submitted: ['working', 'canceled', 'rejected'],
    working: ['completed', 'failed', 'interrupted'],
    completed: [],
    failed: [],
    interrupted: [],
    rejected: [],
    canceled: []
};

const Cursor = z.number().int().nonnegative();
const PageLimit = z.number().int().min(1).max(RelayLimits.pageItems);
const MaxBytes = z.number().int().min(256).max(RelayLimits.outputBytes);

export const RelayOperation = z.discriminatedUnion('op', [
    z.object({ op: z.literal('hello') }).strict(),
    z
        .object({
            op: z.literal('send'),
            messageId: Id,
            threadId: Id.optional(),
            kind: MessageKind.default('task'),
            text: Text,
            origin: Origin,
            hops: z.number().int().min(0).max(100).default(0),
            via: z.array(z.string().min(1).max(270)).max(RelayLimits.maxVia).default([])
        })
        .strict(),
    z
        .object({
            op: z.literal('status'),
            threadId: Id.optional(),
            messageId: Id.optional(),
            laneRef: LaneRef.optional(),
            before: Cursor.optional(),
            limit: PageLimit.default(5),
            maxBytes: MaxBytes.default(RelayLimits.outputBytes)
        })
        .strict(),
    z
        .object({
            op: z.literal('replies'),
            threadId: Id,
            since: Cursor.default(0),
            limit: PageLimit.default(RelayLimits.pageItems),
            maxBytes: MaxBytes.default(RelayLimits.outputBytes)
        })
        .strict(),
    z
        .object({
            op: z.literal('wait'),
            threadId: Id,
            since: Cursor.default(0),
            timeoutMs: z.number().int().min(0).max(RelayLimits.maxWaitMs).default(18_000),
            maxBytes: MaxBytes.default(RelayLimits.outputBytes)
        })
        .strict(),
    z
        .object({
            op: z.literal('context'),
            threadId: Id.optional(),
            laneRef: LaneRef.optional(),
            host: HostName.optional(),
            maxBytes: MaxBytes.default(4096)
        })
        .strict(),
    z
        .object({
            op: z.literal('history'),
            /** Opaque turn cursor from a previous page; absent means newest. */
            before: Cursor.optional(),
            limit: z.number().int().min(1).max(10).default(6),
            tools: z.boolean().default(false),
            maxBytes: MaxBytes.default(RelayLimits.outputBytes)
        })
        .strict(),
    z.object({ op: z.literal('cancel'), messageId: Id }).strict()
]);
export type RelayOperation = z.infer<typeof RelayOperation>;
export type RelayOperationInput = z.input<typeof RelayOperation>;

export const RelayRequest = z.object({ id: Id, operation: RelayOperation }).strict();
export const RelayResponse = z
    .object({
        id: z.string().max(64),
        ok: z.boolean(),
        data: z.unknown().optional(),
        error: z.string().max(2000).optional(),
        code: RelayErrorCode.optional()
    })
    .strict();
export type RelayResponse = z.infer<typeof RelayResponse>;

/** One journal entry in a thread. `seq` is monotonic per thread, starting at 1. */
export const ThreadItem = z
    .object({
        seq: z.number().int().positive(),
        messageId: Id,
        kind: z.enum(['state', 'reply', 'error']),
        /** For `state` items. */
        state: MessageState.optional(),
        /** For reply items split across parts: 1-based part number and total. */
        part: z.number().int().positive().optional(),
        parts: z.number().int().positive().optional(),
        text: z.string().optional(),
        at: z.string().datetime()
    })
    .strict();
export type ThreadItem = z.infer<typeof ThreadItem>;

export const RelayMessage = z
    .object({
        messageId: Id,
        threadId: Id,
        kind: MessageKind,
        state: MessageState,
        origin: Origin,
        hops: z.number().int().nonnegative(),
        via: z.array(z.string()),
        textBytes: z.number().int().nonnegative(),
        sentAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
        reason: z.string().optional()
    })
    .strict();
export type RelayMessage = z.infer<typeof RelayMessage>;

/** Metadata attached to `ChannelMessage.metadata.relay` for a relay turn. */
export interface RelayTurnMetadata {
    readonly messageId: string;
    readonly threadId: string;
    readonly origin: Origin;
    readonly hops: number;
    readonly via: readonly string[];
}

/** CLI process exit codes. Documented in the Phosphor skill. */
export const RelayExitCode = {
    ok: 0,
    usage: 2,
    disabled: 3,
    unavailable: 4,
    rejected: 5,
    timedOut: 6,
    internal: 1
} as const;

/**
 * JSON for CLI output: one line, with `& < >` escaped so tool wrappers that HTML-escape output
 * cannot change what a parser sees.
 */
export function safeJson(value: unknown): string {
    return JSON.stringify(value)
        .replace(/&/g, '\\u0026')
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e');
}

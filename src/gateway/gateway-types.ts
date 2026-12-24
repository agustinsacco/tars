import type { ToolStep, TurnUpdate } from '../harness/turn-log.js';
import type { CoreStage } from './diagnostics.js';
/**
 * The user transcript is the turn text. A speech frontend may supply a separate advisory
 * interpretation. `live: true` marks a transcript finalized by the live voice pipeline; it is
 * only admitted for shared, attachment-free turns with empty instructions. The gateway passes
 * `live` to the run only when true.
 */
export interface VoiceHandoff {
    transcript: string;
    instructions: string;
    live?: boolean;
    /** The owner spoke over a reply, so a word may be clipped and the reply cut short. */
    overlap?: true;
}

/** Cards for the narrow reads Live does without the main model. Names and outcomes are fixed. */
export const TOOL_ACTIVITY_LABELS = {
    memory: 'Memory',
    calendar: 'Calendar',
    mail: 'Mail headers',
    workers: 'Workers',
    skills: 'Skills'
} as const;
export type ToolActivityName = keyof typeof TOOL_ACTIVITY_LABELS;
export const TOOL_ACTIVITY_SUMMARIES = [
    'Found results',
    'Nothing found',
    'Partial results',
    'Reminders only',
    'No connected source',
    'Not authorized',
    'Unavailable'
] as const;
export type ToolActivitySummary = (typeof TOOL_ACTIVITY_SUMMARIES)[number];
export const TOOL_ACTIVITY_STATES = ['running', 'done', 'failed', 'cancelled'] as const;
export const MAX_TOOL_ACTIVITY = 200;

/**
 * One tool card. `elapsedMs` is the final duration, or the time so far while running. The harness
 * writes `detail` and `preview`; both are redacted, short and absent for personal results.
 */
export interface ToolActivity {
    name: string;
    label: string;
    state: (typeof TOOL_ACTIVITY_STATES)[number];
    elapsedMs: number;
    summary?: string;
    detail?: string;
    preview?: string;
}

export function isToolActivityName(name: string): name is ToolActivityName {
    return Object.hasOwn(TOOL_ACTIVITY_LABELS, name);
}

export function isToolActivitySummary(summary: unknown): summary is ToolActivitySummary {
    return (TOOL_ACTIVITY_SUMMARIES as readonly unknown[]).includes(summary);
}

/** Settles one tool card. Unknown summaries are dropped; only the first call counts. */
export type ToolActivityFinish = (state: 'done' | 'failed', summary?: string) => void;

/** Validated, in-memory input only. Never persist or log the base64 data. */
export interface Attachment {
    name: string;
    mime: string;
    data: string;
}

/** Source-device API plus bounded host diagnostics. Never persist tool arguments, output or timing for private turns. */
export interface CoreMetrics {
    mode: 'voice' | 'text';
    elapsedMs: number;
    firstTextMs?: number;
    inputTokens: number;
    cachedTokens?: number;
    outputTokens: number;
    toolCalls: number;
}

export interface RecentMessage {
    role: 'user' | 'assistant';
    text: string;
    calendarRead?: boolean;
    /** A Live mail card. Only the immediately preceding, same-device single
     * read is eligible to anchor a short follow-up. Never pass headers to a model. */
    mailRead?: 'prior' | 'current';
}

export interface LiveTurn {
    readonly turnId: string;
    /** Name of the paired device that sent the turn. */
    readonly from?: string;
    /** Adds or updates one tool call of the main model. Absent on private turns. */
    step?: (step: Omit<ToolStep, 'elapsedMs'>) => void;
    trace?: (stage: CoreStage, tool?: string) => void;
    complete?: (metrics: CoreMetrics) => void;
    attachments: Attachment[];
    /** Only assistant-visible text and safe status labels, never reasoning or tool arguments. */
    update: (event: TurnUpdate) => void;
    /** Live voice only: says one short line about work in progress. */
    say?: (text: string) => void;
    /**
     * Starts a tool card for an allowlisted {@link ToolActivityName}; other names are ignored.
     * Absent on private and attachment turns.
     */
    tool?: (name: string) => ToolActivityFinish;
    /**
     * Six (extended: sixteen) earlier completed shared messages, oldest first, bounded in length. Never
     * includes file, private or unfinished turns. Ephemeral context: do not log or persist it.
     * Absent on private and attachment turns.
     */
    recent?: (liveOnly?: boolean, extended?: boolean) => RecentMessage[];
}

/**
 * Runs one owner turn and resolves with the assistant's final reply text.
 *
 * - `signal` aborts on cancel, device revocation, timeout or shutdown. The implementation must
 *   stop model streaming, tools and other work when it fires; the gateway never starts the next
 *   turn until this promise settles. A result that arrives after abort is discarded.
 * - `isPrivate` turns must not read or write shared conversation history, durable memory or any
 *   other persistent store, and must not be logged with their text.
 * - Rejecting marks the turn failed with a generic notice. Private and attachment errors are
 *   redacted before logging.
 */
export type GatewayRun = (
    text: string,
    signal: AbortSignal,
    isPrivate: boolean,
    effect?: { turnId: string; committed: () => void },
    voice?: VoiceHandoff,
    live?: LiveTurn
) => Promise<string>;

/** Request metadata for {@link GatewayHandle}. The gateway has already authenticated the device. */
export interface GatewayRequestContext {
    deviceId: string;
    /** Aborts when the client disconnects, the device is revoked or the gateway stops. */
    signal: AbortSignal;
}

/**
 * Serves every authenticated `/v2` endpoint the gateway does not own itself (settings, memory,
 * calendar, inbox, voice, browser, …).
 *
 * - `method` is upper case. `path` is the raw (still percent-encoded) pathname, starting with `/v2`, without the
 *   query string.
 * - `body` is `undefined` when the request has no body, the parsed JSON value for
 *   `application/json`, or a `Buffer` with the raw bytes for `audio/wav`.
 * - Resolve with a JSON-serializable value for a 200 JSON response, a `Buffer` for a 200
 *   `audio/wav` response, or `undefined` when no such endpoint exists (404).
 * - Throw {@link GatewayError} for a specific status, or a plain `Error` for an invalid request
 *   (400 with its message). Anything else becomes a generic 500.
 */
export type GatewayHandle = (
    method: string,
    path: string,
    body: unknown,
    context: GatewayRequestContext
) => Promise<unknown>;

/** An error whose message is safe to show to the client, with its HTTP status. */
export class GatewayError extends Error {
    constructor(
        readonly status: number,
        message: string
    ) {
        super(message);
        this.name = 'GatewayError';
    }
}

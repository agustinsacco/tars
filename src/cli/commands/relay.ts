import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getTarsHome } from '../../utils/paths.js';
import { RelayClient } from '../../relay/relay-client.js';
import { loadLaneRelaySettings } from '../../relay/relay-settings.js';
import {
    RelayError,
    RelayExitCode,
    RelayLimits,
    RelayOperation,
    safeJson,
    type RelayErrorCode,
    type RelayOperationInput,
    type RelayResponse
} from '../../relay/protocol.js';

/**
 * `tars relay <op>`: the lane-facing CLI for the relay socket. It is run by agents through
 * `phosphor machine exec`, which gives it no stdin, at most 1,536 argv bytes and keeps only a
 * 2 KiB head and 4 KiB tail of output. So it never reads stdin, takes long text from env chunks,
 * and prints exactly one `safeJson` line of at most `RelayLimits.outputBytes` bytes, errors
 * included, with an exit code from `RelayExitCode`.
 */

export const RELAY_OPS = [
    'hello',
    'send',
    'status',
    'replies',
    'wait',
    'context',
    'history',
    'cancel'
] as const;
type RelayCliOp = (typeof RELAY_OPS)[number];

/** `--text` travels in argv, which Phosphor caps at 1,536 bytes for the whole command. */
export const TEXT_FLAG_BYTES = 400;
/** Phosphor caps one env value at 512 bytes. */
export const TEXT_CHUNK_BYTES = 500;
export const TEXT_CHUNK_COUNT = 14;
const TEXT_ENV_PREFIX = 'TARS_RELAY_TEXT_';
const DEFAULT_WAIT_SEC = 18;
const MAX_WAIT_SEC = RelayLimits.maxWaitMs / 1000;
const MIN_PAGE_BYTES = 256;
/** A success line is the data object with `"ok":true,` added, plus the trailing newline. */
const SUCCESS_LINE_OVERHEAD = Buffer.byteLength('"ok":true,') + 1;
/** Even fully escaped (6 bytes per character), an error line stays far below the cap. */
const MAX_ERROR_CHARS = 600;
const USAGE = `Usage: tars relay <${RELAY_OPS.join('|')}> [--flag value ...]; see the tars-relay skill`;

const VALUE_FLAGS: Record<RelayCliOp, readonly string[]> = {
    hello: [],
    send: [
        'from-host',
        'lane',
        'session',
        'agent',
        'lineage',
        'kind',
        'thread',
        'message-id',
        'hops',
        'via',
        'text'
    ],
    status: ['thread', 'message-id', 'lane', 'before', 'limit', 'max-bytes'],
    replies: ['thread', 'since', 'limit', 'max-bytes'],
    wait: ['thread', 'since', 'timeout', 'max-bytes'],
    context: ['thread', 'lane', 'from-host', 'max-bytes'],
    history: ['before', 'limit', 'max-bytes'],
    cancel: ['message-id']
};
const BOOLEAN_FLAGS: Record<RelayCliOp, readonly string[]> = {
    hello: [],
    send: ['unattended'],
    status: [],
    replies: [],
    wait: [],
    context: [],
    history: ['tools'],
    cancel: []
};
const PAGED_OPS: ReadonlySet<RelayCliOp> = new Set([
    'status',
    'replies',
    'wait',
    'context',
    'history'
]);

/** Bad flags or text; always exit 2 and never reach the socket. */
export class RelayUsageError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RelayUsageError';
    }
}

export interface RelayCommand {
    op: RelayCliOp;
    operation: RelayOperationInput;
}
export interface RelayCliResult {
    exitCode: number;
    /** One `safeJson` line without the trailing newline. */
    line: string;
}
export interface RelayCliOptions {
    home: string;
    env: NodeJS.ProcessEnv;
    /** `process.getuid()`; undefined on platforms without uids. */
    uid: number | undefined;
}

function utf8Bytes(text: string): number {
    return Buffer.byteLength(text, 'utf8');
}

interface ParsedFlags {
    values: Map<string, string>;
    booleans: Set<string>;
}
function parseFlags(op: RelayCliOp, args: readonly string[]): ParsedFlags {
    const values = new Map<string, string>(),
        booleans = new Set<string>();
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        const match = /^--([a-z][a-z-]*)(?:=([\s\S]*))?$/.exec(arg);
        if (!match)
            throw new RelayUsageError(`Unexpected argument "${arg.slice(0, 40)}". ${USAGE}`);
        const [, name, inline] = match;
        if (values.has(name) || booleans.has(name))
            throw new RelayUsageError(`--${name} given more than once`);
        if (BOOLEAN_FLAGS[op].includes(name)) {
            if (inline !== undefined) throw new RelayUsageError(`--${name} takes no value`);
            booleans.add(name);
        } else if (VALUE_FLAGS[op].includes(name)) {
            const value = inline ?? args[++index];
            if (value === undefined) throw new RelayUsageError(`--${name} needs a value`);
            values.set(name, value);
        } else {
            throw new RelayUsageError(`Unknown flag --${name} for "tars relay ${op}"`);
        }
    }
    return { values, booleans };
}
function integerFlag(flags: ParsedFlags, name: string): number | undefined {
    const value = flags.values.get(name);
    if (value === undefined) return undefined;
    if (!/^\d{1,9}$/.test(value))
        throw new RelayUsageError(`--${name} must be a non-negative integer`);
    return Number(value);
}
function requiredFlag(flags: ParsedFlags, name: string, op: RelayCliOp): string {
    const value = flags.values.get(name);
    if (value === undefined) throw new RelayUsageError(`"tars relay ${op}" needs --${name}`);
    return value;
}

/**
 * Message text from `--text` (at most 400 bytes) or from env `TARS_RELAY_TEXT_01..14` joined in
 * order (each at most 500 bytes). Never from stdin, which Phosphor sets to /dev/null.
 */
export function readRelayText(flagText: string | undefined, env: NodeJS.ProcessEnv): string {
    const chunks = new Map<number, string>();
    for (const [name, value] of Object.entries(env)) {
        if (!name.startsWith(TEXT_ENV_PREFIX) || value === undefined) continue;
        const match = /^TARS_RELAY_TEXT_(\d\d)$/.exec(name);
        const number = match ? Number(match[1]) : 0;
        if (number < 1 || number > TEXT_CHUNK_COUNT)
            throw new RelayUsageError(
                `Unknown text variable ${name.slice(0, 40)}; use TARS_RELAY_TEXT_01..TARS_RELAY_TEXT_${TEXT_CHUNK_COUNT}`
            );
        if (utf8Bytes(value) > TEXT_CHUNK_BYTES)
            throw new RelayUsageError(
                `${name} is ${utf8Bytes(value)} bytes; each chunk is limited to ${TEXT_CHUNK_BYTES} bytes`
            );
        chunks.set(number, value);
    }
    let text: string;
    if (flagText !== undefined) {
        if (chunks.size)
            throw new RelayUsageError('Use --text or TARS_RELAY_TEXT_NN chunks, not both');
        if (utf8Bytes(flagText) > TEXT_FLAG_BYTES)
            throw new RelayUsageError(
                `--text is limited to ${TEXT_FLAG_BYTES} bytes; send longer text in TARS_RELAY_TEXT_01..${TEXT_CHUNK_COUNT} env chunks`
            );
        text = flagText;
    } else {
        if (!chunks.size)
            throw new RelayUsageError('"tars relay send" needs --text or TARS_RELAY_TEXT_01');
        const parts: string[] = [];
        for (let number = 1; number <= chunks.size; number++) {
            const chunk = chunks.get(number);
            if (chunk === undefined)
                throw new RelayUsageError(
                    `TARS_RELAY_TEXT_${String(number).padStart(2, '0')} is missing; chunks must be numbered from 01 without gaps`
                );
            parts.push(chunk);
        }
        text = parts.join('');
    }
    if (text.includes('\uFFFD'))
        throw new RelayUsageError(
            'Text contains U+FFFD: a chunk was split inside a character. Split at character boundaries'
        );
    if (!text.trim()) throw new RelayUsageError('Text is empty');
    if (utf8Bytes(text) > RelayLimits.textBytes)
        throw new RelayUsageError(
            `Text is ${utf8Bytes(text)} bytes; the limit is ${RelayLimits.textBytes}`
        );
    return text;
}

function buildOperation(op: RelayCliOp, flags: ParsedFlags, env: NodeJS.ProcessEnv) {
    const value = (name: string) => flags.values.get(name);
    const maxBytes = integerFlag(flags, 'max-bytes');
    switch (op) {
        case 'hello':
            return { op };
        case 'send': {
            const lineage = integerFlag(flags, 'lineage');
            return {
                op,
                messageId: value('message-id') ?? randomUUID(),
                threadId: value('thread'),
                kind: value('kind') ?? 'task',
                text: readRelayText(value('text'), env),
                origin: {
                    kind: 'agent_for_owner',
                    host: requiredFlag(flags, 'from-host', op),
                    laneRef: requiredFlag(flags, 'lane', op),
                    sessionId: value('session'),
                    agent: value('agent'),
                    lineage,
                    unattended: flags.booleans.has('unattended') || undefined,
                    asserted: true
                },
                hops: integerFlag(flags, 'hops') ?? 0,
                via: (value('via') ?? '')
                    .split(',')
                    .map((entry) => entry.trim())
                    .filter(Boolean)
            };
        }
        case 'status':
            return {
                op,
                threadId: value('thread'),
                messageId: value('message-id'),
                laneRef: value('lane'),
                before: integerFlag(flags, 'before'),
                limit: integerFlag(flags, 'limit'),
                maxBytes
            };
        case 'replies':
            return {
                op,
                threadId: requiredFlag(flags, 'thread', op),
                since: integerFlag(flags, 'since'),
                limit: integerFlag(flags, 'limit'),
                maxBytes
            };
        case 'wait': {
            const seconds = integerFlag(flags, 'timeout') ?? DEFAULT_WAIT_SEC;
            if (seconds > MAX_WAIT_SEC)
                throw new RelayUsageError(`--timeout is at most ${MAX_WAIT_SEC} seconds`);
            return {
                op,
                threadId: requiredFlag(flags, 'thread', op),
                since: integerFlag(flags, 'since'),
                timeoutMs: seconds * 1000,
                maxBytes
            };
        }
        case 'context':
            return {
                op,
                threadId: value('thread'),
                laneRef: value('lane'),
                host: value('from-host'),
                maxBytes
            };
        case 'history':
            return {
                op,
                before: integerFlag(flags, 'before'),
                limit: integerFlag(flags, 'limit'),
                tools: flags.booleans.has('tools') || undefined,
                maxBytes
            };
        case 'cancel':
            return { op, messageId: requiredFlag(flags, 'message-id', op) };
    }
}
function dropUndefined(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(dropUndefined);
    if (value && typeof value === 'object')
        return Object.fromEntries(
            Object.entries(value)
                .filter(([, entry]) => entry !== undefined)
                .map(([key, entry]) => [key, dropUndefined(entry)])
        );
    return value;
}

/** Parses `tars relay` arguments and validates the operation against the wire schema. */
export function parseRelayCommand(args: readonly string[], env: NodeJS.ProcessEnv): RelayCommand {
    const [op, ...rest] = args;
    if (!op || !(RELAY_OPS as readonly string[]).includes(op)) throw new RelayUsageError(USAGE);
    const relayOp = op as RelayCliOp;
    const operation = dropUndefined(buildOperation(relayOp, parseFlags(relayOp, rest), env));
    const parsed = RelayOperation.safeParse(operation);
    if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const field = issue.path.join('.') || 'operation';
        throw new RelayUsageError(`Invalid ${field}: ${issue.message}`);
    }
    return { op: relayOp, operation: operation as RelayOperationInput };
}

export function relaySocketPath(home: string): string {
    return path.join(home, 'run', 'relay', 'relay.sock');
}

const EXIT_BY_CODE: Partial<Record<RelayErrorCode, number>> = {
    bad_request: RelayExitCode.usage,
    disabled: RelayExitCode.disabled,
    unavailable: RelayExitCode.unavailable,
    rejected_rate: RelayExitCode.rejected,
    rejected_queue: RelayExitCode.rejected,
    rejected_hops: RelayExitCode.rejected,
    rejected_lineage: RelayExitCode.rejected,
    rejected_loop: RelayExitCode.rejected,
    rejected_host: RelayExitCode.rejected,
    conflict: RelayExitCode.rejected,
    not_found: RelayExitCode.rejected,
    not_cancelable: RelayExitCode.rejected,
    internal: RelayExitCode.internal
};

function fitsOutput(line: string): boolean {
    return utf8Bytes(line) + 1 <= RelayLimits.outputBytes;
}
/** Error line; the message is cut so the line always fits the output cap. */
export function relayFailure(code: RelayErrorCode, error: string): RelayCliResult {
    const chars = Array.from(error);
    const message =
        chars.length > MAX_ERROR_CHARS ? chars.slice(0, MAX_ERROR_CHARS).join('') + '…' : error;
    return {
        exitCode: EXIT_BY_CODE[code] ?? RelayExitCode.internal,
        line: safeJson({ ok: false, code, error: message })
    };
}
function fromResponse(op: RelayCliOp, response: RelayResponse): RelayCliResult {
    if (!response.ok) return relayFailure(response.code ?? 'internal', response.error ?? 'Failed');
    const data = response.data;
    const body =
        data && typeof data === 'object' && !Array.isArray(data)
            ? { ok: true, ...(data as Record<string, unknown>) }
            : { ok: true, data };
    const timedOut = op === 'wait' && (data as { timedOut?: unknown } | null)?.timedOut === true;
    return {
        exitCode: timedOut ? RelayExitCode.timedOut : RelayExitCode.ok,
        line: safeJson(body)
    };
}

/** Refuses a socket (or its directory) that is a symlink, not ours, or not a socket. */
function checkSocket(socketPath: string, uid: number | undefined): 'missing' | string | undefined {
    const directory = path.dirname(socketPath);
    let stats: fs.Stats;
    try {
        const directoryStats = fs.lstatSync(directory);
        if (!directoryStats.isDirectory())
            return `${directory} is not a directory (symlinks are refused)`;
        if (uid !== undefined && directoryStats.uid !== uid)
            return `${directory} is not owned by the current user`;
        stats = fs.lstatSync(socketPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
        throw error;
    }
    if (!stats.isSocket()) return `${socketPath} is not a socket (symlinks are refused)`;
    if (uid !== undefined && stats.uid !== uid)
        return `${socketPath} is not owned by the current user`;
    return undefined;
}

async function request(client: RelayClient, command: RelayCommand): Promise<RelayCliResult> {
    if (!PAGED_OPS.has(command.op)) {
        const result = fromResponse(command.op, await client.request(command.operation));
        return fitsOutput(result.line)
            ? result
            : relayFailure('internal', 'Response could not fit the 5,500-byte output limit');
    }
    // Ask for pages that fit once printed; shrink and re-read if escaping made a line too long.
    const requested = (command.operation as { maxBytes?: number }).maxBytes;
    let budget = Math.min(
        requested ?? (command.op === 'context' ? 4096 : RelayLimits.outputBytes),
        RelayLimits.outputBytes - SUCCESS_LINE_OVERHEAD
    );
    for (;;) {
        const response = await client.request({
            ...command.operation,
            maxBytes: budget
        } as RelayOperationInput);
        const result = fromResponse(command.op, response);
        if (fitsOutput(result.line)) return result;
        if (budget <= MIN_PAGE_BYTES) break;
        // Escaping grows a page roughly in proportion to its size; scale the budget down by that.
        const scaled = Math.floor(
            (budget * RelayLimits.outputBytes) / (utf8Bytes(result.line) + 1)
        );
        budget = Math.max(MIN_PAGE_BYTES, Math.min(budget, scaled) - 64);
    }
    return relayFailure(
        'internal',
        'Response could not fit the 5,500-byte output limit; ask for fewer items with --limit'
    );
}

function unavailableHint(reason: string): string {
    return `${reason}. Tars may be stopped or too old for the relay; tell the user. Never start or restart Tars.`;
}

/** Runs one `tars relay` invocation. Never throws; the result is the line to print. */
export async function runRelay(
    args: readonly string[],
    options: RelayCliOptions
): Promise<RelayCliResult> {
    if (options.uid === 0) return relayFailure('unavailable', 'tars relay refuses to run as root');
    let command: RelayCommand;
    try {
        command = parseRelayCommand(args, options.env);
    } catch (error) {
        if (error instanceof RelayUsageError) return relayFailure('bad_request', error.message);
        throw error;
    }
    const socketPath = relaySocketPath(options.home);
    let problem: string | undefined;
    try {
        problem = checkSocket(socketPath, options.uid);
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return relayFailure('unavailable', `Cannot inspect the relay socket: ${reason}`);
    }
    if (problem === 'missing') {
        let reason = '';
        const settings = loadLaneRelaySettings(path.join(options.home, 'config.json'), (text) => {
            reason = ` ${text}`;
        });
        if (!settings.enabled)
            return relayFailure(
                'disabled',
                `The lane relay is disabled on this Tars (channels.laneRelay.enabled).${reason} Tell the user.`
            );
        return relayFailure('unavailable', unavailableHint('The relay socket is not running'));
    }
    if (problem) return relayFailure('unavailable', `Refusing the relay socket: ${problem}`);
    const client = new RelayClient(socketPath);
    try {
        return await request(client, command);
    } catch (error) {
        if (error instanceof RelayError)
            return relayFailure(
                error.code,
                error.code === 'unavailable' ? unavailableHint(error.message) : error.message
            );
        return relayFailure('internal', error instanceof Error ? error.message : String(error));
    } finally {
        client.close();
    }
}

/** CLI entry: prints one line to stdout and returns the exit code. */
export async function relay(args: readonly string[]): Promise<number> {
    let result: RelayCliResult;
    try {
        result = await runRelay(args, {
            home: getTarsHome(),
            env: process.env,
            uid: process.getuid?.()
        });
    } catch (error) {
        result = relayFailure('internal', error instanceof Error ? error.message : String(error));
    }
    process.stdout.write(`${result.line}\n`);
    return result.exitCode;
}

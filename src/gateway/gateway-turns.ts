import type { Diagnostics, CoreStage } from './diagnostics.js';
import { isUtf8 } from 'node:buffer';
import type { SavedNote } from '../memory/ledger.js';
import {
    isFinished,
    type TurnHandle,
    type TurnLog,
    type TurnSnapshot
} from '../harness/turn-log.js';
import { asksForSilence } from '../utils/language.js';
import { hmacHex, sha256Hex } from './gateway-secrets.js';
import { SpeechTrack, type SpokenPart } from './speech.js';
import {
    HOST_DEVICE_ID,
    type GatewayStore,
    type HistoryMessage,
    type StoredToolActivity,
    type TurnState,
    type SavedRef
} from './gateway-store.js';
import {
    GatewayError,
    MAX_TOOL_ACTIVITY,
    TOOL_ACTIVITY_LABELS,
    isToolActivityName,
    isToolActivitySummary,
    type Attachment,
    type GatewayRun,
    type CoreMetrics,
    type LiveTurn,
    type ToolActivity,
    type ToolActivityFinish,
    type ToolActivityName,
    type VoiceHandoff
} from './gateway-types.js';

export const TURN_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export const MAX_TURN_TEXT_CHARS = 32_000;
export const MAX_QUEUED_TURNS = 20;
export const MAX_ATTACHMENTS = 4;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 2048;
const MAX_DOCUMENT_BYTES = 64 * 1024;
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_BUFFERED_ATTACHMENT_BYTES = 16 * 1024 * 1024;
const MAX_PARTIAL_CHARS = 256 * 1024;
const MAX_ACTIVITY_CHARS = 160;
const MAX_RECENT_PROVENANCE = 200;
/** Finished voice replies a device may still be reading aloud. */
const MAX_RECENT_SPEECH = 20;
/** Voice turns that may run together: the owner can keep talking while the main model works. */
export const MAX_LIVE_TURNS = 3;
/** The same limit as every other surface. Cancel is always available. */
export const DEFAULT_TURN_TIMEOUT_MS = 60 * 60 * 1000;
export const PRIVATE_RETENTION_MS = 30 * 60 * 1000;
const CANCEL_SETTLE_MS = 2000;
const CANCEL_POLL_MS = 250;
const STOP_SETTLE_MS = 5000;

export const FAILED_NOTICE = 'The assistant could not complete this turn.';
export const TIMEOUT_NOTICE = 'The turn timed out and was stopped.';
export const INTERRUPTED_NOTICE = 'Interrupted by a host restart. It was not retried.';
export const SHUTDOWN_NOTICE = 'Interrupted by a host shutdown. It was not retried.';

type AbortCause = 'cancel' | 'revoked' | 'timeout' | 'shutdown';

interface PendingTool extends Omit<ToolActivity, 'elapsedMs'> {
    id: string;
    started: number;
    elapsedMs?: number;
}

interface PendingTurn {
    admitted: number;
    id: string;
    deviceId: string;
    isPrivate: boolean;
    text: string;
    voice?: VoiceHandoff;
    attachments: Attachment[];
    attachmentBytes: number;
    privateMac?: string;
    stages?: Set<CoreStage>;
    metrics?: CoreMetrics;
    partial?: string;
    activity?: string;
    tools?: PendingTool[];
    state: TurnState;
    /** Reply or notice once terminal. Only private replies depend on this copy. */
    result: string;
    controller?: AbortController;
    cause?: AbortCause;
    committed?: boolean;
    /** Absent for private turns: no other surface may see them. */
    log?: TurnHandle;
    /** Live voice only. */
    speech?: SpeechTrack;
    settled?: Promise<void>;
    purgeTimer?: NodeJS.Timeout;
}

/** Observed processing path, not attribution of the final text to a model. */
export interface TurnProvenance {
    route: 'local' | 'gemma' | 'core' | 'escalation' | 'gemma_escalation';
    /** Admission to completion, including queue time. */
    elapsedMs: number;
}

const RULE_BASED_STAGES = new Set<CoreStage>([
    'direct',
    'live_capabilities',
    'live_clarify',
    'live_blocked'
]);

function processingRoute(live: PendingTurn): TurnProvenance['route'] | undefined {
    const stages = live.stages;
    const gemma = stages?.has('live_plan') || stages?.has('live_answer');
    if (stages?.has('live_escalate')) return gemma ? 'gemma_escalation' : 'escalation';
    if (live.metrics || stages?.has('acquired') || stages?.has('first_text')) return 'core';
    if (gemma) return 'gemma';
    // `direct` also precedes inference. Only report a rule-based path if those were
    // the only steps observed on the completed turn. Tool events alone are ambiguous.
    if (!stages?.size) return;
    const directLive = live.voice?.live && stages.has('direct');
    for (const stage of stages) {
        if (directLive && (stage === 'tool_start' || stage === 'tool_end')) continue;
        if (!RULE_BASED_STAGES.has(stage)) return;
    }
    return 'local';
}

export interface TurnView {
    metrics?: CoreMetrics;
    provenance?: TurnProvenance;
    id: string;
    state: TurnState;
    text: string;
    partial?: string;
    activity?: string;
    tools?: ToolActivity[];
    /** Live voice: what to read aloud so far, in order. Only for the device that spoke. */
    speech?: readonly SpokenPart[];
}
export interface TurnSubmission {
    id: string;
    text: string;
    private?: boolean;
    voice?: VoiceHandoff;
    attachments?: Attachment[];
}
export interface GatewayTurnsOptions {
    diagnostics?: Diagnostics;
    /** Live view shared with every other surface. */
    log?: TurnLog;
    deviceName?: (deviceId: string) => string | undefined;
    timeoutMs?: number;
    privateRetentionMs?: number;
    /** Reads what became of a memory that a turn saved. Without it, history shows no notes. */
    savedNote?: (id: string, revision: number) => SavedNote;
    /** Receives run failures. For private turns, do not record anything derived from the text. */
    onError?: (turnId: string, error: unknown, isPrivate: boolean) => void;
}

function checkDimensions(width: number, height: number): void {
    if (!width || !height) throw new GatewayError(400, 'Invalid image dimensions');
    if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION)
        throw new GatewayError(413, 'Image dimensions exceed 2048 pixels');
}

// Signature, 13-byte IHDR, then bounded chunks through image data and IEND. Never inflate pixels.
const PNG_HEADER = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
function checkPng(bytes: Buffer): void {
    const invalid = new GatewayError(400, 'Invalid PNG image');
    if (bytes.length < 33 || !bytes.subarray(0, 16).equals(PNG_HEADER)) throw invalid;
    checkDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    let hasData = false;
    for (let offset = 33; offset + 12 <= bytes.length;) {
        const length = bytes.readUInt32BE(offset);
        const type = bytes.toString('latin1', offset + 4, offset + 8);
        offset += 12 + length;
        if (offset > bytes.length || type === 'IHDR') throw invalid;
        if (type === 'IDAT' && length) hasData = true;
        if (type === 'IEND') {
            if (!length && hasData && offset === bytes.length) return;
            throw invalid;
        }
    }
    throw invalid;
}

// SOF is not at a fixed offset. Skip length-prefixed JPEG metadata up to the first scan.
function checkJpeg(bytes: Buffer): void {
    const invalid = new GatewayError(400, 'Invalid JPEG image');
    if (
        bytes.length < 4 ||
        bytes.readUInt16BE(0) !== 0xffd8 ||
        bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
    )
        throw invalid;
    let hasFrame = false;
    for (let offset = 2; offset + 4 <= bytes.length;) {
        if (bytes[offset++] !== 0xff) throw invalid;
        while (bytes[offset] === 0xff) offset++;
        const marker = bytes[offset++];
        if (offset + 2 > bytes.length || marker === 0 || (marker >= 0xd0 && marker <= 0xd9))
            throw invalid;
        const length = bytes.readUInt16BE(offset);
        if (length < 2 || offset + length > bytes.length - 2) throw invalid;
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            if (hasFrame || length < 11 || length !== 8 + 3 * bytes[offset + 7]) throw invalid;
            checkDimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
            hasFrame = true;
        }
        if (marker === 0xda) {
            if (
                !hasFrame ||
                length < 8 ||
                length !== 6 + 2 * bytes[offset + 2] ||
                offset + length >= bytes.length - 2
            )
                throw invalid;
            return;
        }
        offset += length;
    }
    throw invalid;
}

function validateAttachments(files: Attachment[]): number {
    if (!files.length || files.length > MAX_ATTACHMENTS)
        throw new GatewayError(400, 'Attach 1 to 4 files');
    let total = 0;
    let documents = 0;
    for (const { name, mime, data } of files) {
        if (
            name.length > 240 ||
            [...name].length > 120 ||
            !name.trim() ||
            ['.', '..'].includes(name.trim()) ||
            /[\p{Cc}\p{Cf}\p{Cs}\\/]|^[a-z]:/iu.test(name)
        )
            throw new GatewayError(400, 'Invalid attachment name');
        if (mime !== 'text/plain' && mime !== 'image/jpeg' && mime !== 'image/png')
            throw new GatewayError(400, 'Unsupported attachment type');
        const limit = mime === 'text/plain' ? MAX_DOCUMENT_BYTES - documents : MAX_IMAGE_BYTES;
        if (data.length > Math.ceil(limit / 3) * 4)
            throw new GatewayError(413, 'Attachment is too large');
        const bytes = Buffer.from(data, 'base64');
        if (!bytes.length || bytes.toString('base64') !== data)
            throw new GatewayError(400, 'Invalid attachment encoding');
        total += bytes.length;
        if (bytes.length > limit || total > MAX_ATTACHMENT_BYTES)
            throw new GatewayError(413, 'Attachments are too large');
        if (mime === 'text/plain') {
            if (!isUtf8(bytes) || bytes.includes(0))
                throw new GatewayError(400, 'Invalid UTF-8 document');
            documents += bytes.length;
        } else if (mime === 'image/png') checkPng(bytes);
        else checkJpeg(bytes);
    }
    return total;
}

function isTerminal(state: TurnState): boolean {
    return state === 'done' || state === 'failed' || state === 'cancelled';
}

function toolView(tool: PendingTool, now: number): ToolActivity {
    return {
        name: tool.name,
        label: tool.label,
        state: tool.state,
        elapsedMs: tool.elapsedMs ?? Math.round(now - tool.started),
        ...(tool.summary && { summary: tool.summary }),
        ...(tool.detail && { detail: tool.detail }),
        ...(tool.preview && { preview: tool.preview })
    };
}

/** Tools still running when the turn ended were stopped without a result. */
function settledTools(tools: PendingTool[] | undefined, now: number): StoredToolActivity[] {
    return (tools ?? []).map((tool) => {
        const view = toolView(tool, now);
        return { ...view, state: view.state === 'running' ? 'cancelled' : view.state };
    });
}

function settleWithin(promise: Promise<void> | undefined, ms: number): Promise<void> {
    if (!promise) return Promise.resolve();
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
        promise,
        new Promise<void>((resolve) => {
            timer = setTimeout(resolve, ms);
        })
    ]).finally(() => clearTimeout(timer));
}

/**
 * One-writer turn sequencer. Typed turns run strictly one at a time through the injected `run`
 * callback. A few live voice turns may run beside them, so TARS can keep talking while it works;
 * the harness still gives the shared conversation to one of them at a time. Shared turns are durable and appear in history; private turns keep their text and
 * reply only in memory, are visible only to the device that sent them and expire after a
 * retention window. Nothing admitted by an earlier process is ever re-run.
 */
export class GatewayTurns {
    private readonly latest = new Map<string, { id: string; metrics: CoreMetrics }>();
    // Like metrics, scoped to the submitting device and never persisted in shared history.
    private readonly provenance = new Map<string, { deviceId: string; value: TurnProvenance }>();
    private readonly speech = new Map<string, { deviceId: string; track: SpeechTrack }>();
    private readonly live = new Map<string, PendingTurn>();
    private readonly queue: string[] = [];
    private bufferedAttachmentBytes = 0;
    private readonly timeoutMs: number;
    private readonly privateRetentionMs: number;
    private readonly macKey: string;
    private readonly running = new Set<PendingTurn>();
    private stopped = false;
    private readonly unsubscribe?: () => void;
    constructor(
        private readonly store: GatewayStore,
        private readonly run: GatewayRun,
        private readonly options: GatewayTurnsOptions = {}
    ) {
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
        this.privateRetentionMs = options.privateRetentionMs ?? PRIVATE_RETENTION_MS;
        this.macKey = store.macKey();
        store.failInterruptedTurns(INTERRUPTED_NOTICE);
        this.unsubscribe = options.log?.subscribe((turn, change, stored) => {
            if (!stored) this.storeExternal(turn, change);
            // Also for the gateway's own turns: facts are found after the reply.
            if (turn.saved && isFinished(turn.state) && !this.stopped)
                this.store.setSaved(turn.id, turn.saved);
        });
    }

    /** Turns from Discord, the relay and approvals enter the same history as app turns. */
    private storeExternal(turn: TurnSnapshot, change: 'opened' | 'updated' | 'finished'): void {
        if (this.stopped) return;
        if (change === 'opened') {
            if (this.store.findTurn(turn.id)) return;
            this.store.admitTurn({
                id: turn.id,
                deviceId: HOST_DEVICE_ID,
                isPrivate: false,
                requestMac: hmacHex(this.macKey, JSON.stringify([HOST_DEVICE_ID, turn.id])),
                text: turn.text,
                origin: turn.origin,
                ...(turn.origin === 'relay' && turn.from && { from: turn.from }),
                files: turn.files?.map(({ name, mime }) => ({ name, mime }))
            });
        } else if (change === 'finished' && turn.state !== 'queued' && turn.state !== 'running')
            this.store.updateTurn(
                turn.id,
                turn.state,
                turn.reply ?? '',
                turn.steps.map(({ id: _id, state, ...step }) => ({
                    ...step,
                    elapsedMs: Math.round(step.elapsedMs),
                    state: state === 'running' ? 'cancelled' : state
                }))
            );
    }

    /** Admits a turn durably, or returns the original receipt for an identical retry. */
    submit(deviceId: string, input: TurnSubmission): { view: TurnView; created: boolean } {
        if (this.stopped) throw new GatewayError(503, 'Gateway is shutting down');
        if (!TURN_ID_PATTERN.test(input.id))
            throw new GatewayError(400, 'Turn id must be 8-128 letters, digits, - or _');
        const text = input.text.trim();
        if (!text) throw new GatewayError(400, 'Turn text is empty');
        if (text.length > MAX_TURN_TEXT_CHARS) throw new GatewayError(413, 'Turn text is too long');
        if (input.voice && input.voice.transcript !== input.text)
            throw new GatewayError(400, 'Voice transcript must match the turn text');
        if (input.attachments && input.voice)
            throw new GatewayError(400, 'Voice turns cannot include attachments');
        const isPrivate = input.private === true;
        const liveVoice = input.voice?.live === true;
        if (input.voice?.overlap && !liveVoice)
            throw new GatewayError(400, 'Overlap requires live voice');
        if (liveVoice && (isPrivate || input.attachments || input.voice!.instructions))
            throw new GatewayError(
                400,
                'Live voice turns must be shared, without attachments or instructions'
            );
        const voice: VoiceHandoff | undefined = input.voice && {
            transcript: input.voice.transcript,
            instructions: input.voice.instructions,
            ...(liveVoice && { live: true }),
            ...(input.voice.overlap && { overlap: true as const })
        };
        const attachmentBytes = input.attachments ? validateAttachments(input.attachments) : 0;
        const attachments =
            input.attachments?.map(({ name, mime, data }) => ({ name, mime, data })) ?? [];
        const contentMac = hmacHex(
            this.macKey,
            JSON.stringify([
                deviceId,
                isPrivate,
                text,
                // Legacy digests stay valid: the live marker is only added when true.
                ...(voice ? [voice.instructions, ...(liveVoice ? [true] : [])] : []),
                ...(voice?.overlap ? ['overlap'] : []),
                ...attachments.map(({ name, mime, data }) => [name, mime, sha256Hex(data)])
            ])
        );
        // Private idempotency comparisons involving content exist only during live retention.
        const requestMac = isPrivate
            ? hmacHex(this.macKey, JSON.stringify([deviceId, true, input.id]))
            : contentMac;
        const existing = this.store.findTurn(input.id);
        if (existing) {
            const privateMac = this.live.get(input.id)?.privateMac;
            if (existing.requestMac !== requestMac || (privateMac && privateMac !== contentMac))
                throw new GatewayError(409, 'Turn id was already used for a different request');
            return { view: this.view(deviceId, input.id), created: false };
        }
        if (
            this.queue.length >= MAX_QUEUED_TURNS ||
            this.bufferedAttachmentBytes + attachmentBytes > MAX_BUFFERED_ATTACHMENT_BYTES
        )
            throw new GatewayError(429, 'Too many turns are waiting');
        this.store.admitTurn({
            id: input.id,
            deviceId,
            isPrivate,
            requestMac,
            text,
            liveVoice,
            origin: voice ? 'voice' : undefined,
            files: isPrivate ? undefined : attachments.map(({ name, mime }) => ({ name, mime }))
        });
        this.bufferedAttachmentBytes += attachmentBytes;
        if (!isPrivate)
            this.options.diagnostics?.record(deviceId, input.id, 'gateway', 'queued', {
                count: this.queue.length
            });
        const pending: PendingTurn = {
            admitted: performance.now(),
            id: input.id,
            deviceId,
            isPrivate,
            text,
            voice,
            attachments,
            attachmentBytes,
            privateMac: isPrivate ? contentMac : undefined,
            state: 'queued',
            result: ''
        };
        if (!isPrivate)
            pending.log = this.options.log?.open({
                id: input.id,
                origin: voice ? 'voice' : 'app',
                from: this.options.deviceName?.(deviceId),
                text,
                files: attachments.map(({ name, mime }) => ({ name, mime })),
                stored: true,
                cancel: () => this.abort(pending, 'cancel')
            });
        if (liveVoice) {
            const track = (pending.speech = new SpeechTrack(text));
            this.speech.set(input.id, { deviceId, track });
            if (this.speech.size > MAX_RECENT_SPEECH)
                this.speech.delete(this.speech.keys().next().value!);
        }
        this.live.set(input.id, pending);
        this.queue.push(input.id);
        queueMicrotask(() => this.pump());
        return { view: { id: input.id, state: 'queued', text: '' }, created: true };
    }

    private provenanceFor(deviceId: string, messageId: string): TurnProvenance | undefined {
        const entry = this.provenance.get(messageId);
        return entry?.deviceId === deviceId ? entry.value : undefined;
    }

    history(
        deviceId: string,
        limit: number,
        filters?: { before?: string; query?: string }
    ): Array<Omit<HistoryMessage, 'saved'> & { provenance?: TurnProvenance; saved?: SavedNote[] }> {
        return this.store.listHistory(limit, filters).map(({ saved, ...message }) => {
            const provenance =
                message.role === 'assistant' && this.provenanceFor(deviceId, message.id);
            const notes = this.savedNotes(saved);
            return {
                ...message,
                ...(provenance && { provenance }),
                ...(notes.length && { saved: notes })
            };
        });
    }

    private savedNotes(saved: readonly SavedRef[] = []): SavedNote[] {
        const read = this.options.savedNote;
        if (!read) return [];
        try {
            return saved.map(({ id, revision }) => read(id, revision));
        } catch {
            // Memory is unavailable. The conversation is still readable.
            return [];
        }
    }

    private speechFor(deviceId: string, id: string): { speech?: readonly SpokenPart[] } {
        const entry = this.speech.get(id);
        const parts = entry?.deviceId === deviceId ? entry.track.parts() : [];
        return parts.length ? { speech: [...parts] } : {};
    }

    /** Current state as seen by `deviceId`. Private turns of other devices do not exist for it. */
    view(deviceId: string, id: string): TurnView {
        const live = this.live.get(id);
        if (live) {
            if (live.isPrivate && live.deviceId !== deviceId)
                throw new GatewayError(404, 'Turn not found');
            const view = { id, state: live.state, text: isTerminal(live.state) ? live.result : '' };
            if (live.state !== 'running' || live.cause) return view;
            const now = performance.now();
            return {
                ...view,
                ...(live.partial && { partial: live.partial }),
                ...(live.activity && { activity: live.activity }),
                ...(live.tools?.length && {
                    tools: live.tools.map((tool) => toolView(tool, now))
                }),
                ...this.speechFor(deviceId, id)
            };
        }
        const stored = this.store.findTurn(id);
        if (!stored || (stored.isPrivate && stored.deviceId !== deviceId))
            throw new GatewayError(404, 'Turn not found');
        if (stored.isPrivate) throw new GatewayError(410, 'Private turn is no longer available');
        const last = this.latest.get(deviceId);
        const provenance =
            stored.state === 'done' && this.provenanceFor(deviceId, `${id}.assistant`);
        const tools = isTerminal(stored.state) ? this.store.turnTools(id) : undefined;
        return {
            id,
            state: stored.state,
            text: stored.result ?? '',
            ...(stored.state === 'done' && this.speechFor(deviceId, id)),
            ...(tools && { tools }),
            ...(provenance && { provenance }),
            ...(last?.id === id &&
                stored.deviceId === deviceId &&
                stored.state === 'done' && { metrics: last.metrics })
        };
    }

    /**
     * Cancels a queued turn immediately, or aborts a running one and waits briefly for it to
     * settle. Returns the real state, which stays `running` if the run has not yet stopped.
     */
    async cancel(deviceId: string, id: string): Promise<TurnView> {
        const current = this.view(deviceId, id);
        const live = this.live.get(id);
        if (!live && !isTerminal(current.state) && this.options.log?.cancel(id)) {
            // Another surface owns this turn. It reports the result through the shared log.
            await new Promise((resolve) => setTimeout(resolve, CANCEL_POLL_MS));
            return this.view(deviceId, id);
        }
        if (!live || isTerminal(current.state)) return current;
        this.abort(live, 'cancel');
        await settleWithin(live.settled, CANCEL_SETTLE_MS);
        return this.view(deviceId, id);
    }

    /** Revocation fence: stops the device's queued and running work and drops private replies. */
    fenceDevice(deviceId: string): void {
        this.latest.delete(deviceId);
        for (const [id, entry] of this.speech)
            if (entry.deviceId === deviceId) this.speech.delete(id);
        for (const [id, entry] of this.provenance)
            if (entry.deviceId === deviceId) this.provenance.delete(id);
        for (const live of [...this.live.values()]) {
            if (live.deviceId !== deviceId) continue;
            if (isTerminal(live.state)) {
                if (live.isPrivate) this.forget(live);
                continue;
            }
            this.abort(live, 'revoked');
        }
    }

    /** Stops accepting turns, fails queued ones and aborts the running ones. */
    async stop(): Promise<void> {
        this.stopped = true;
        this.latest.clear();
        this.provenance.clear();
        this.speech.clear();
        for (const id of this.queue.splice(0)) {
            const live = this.live.get(id);
            if (live) this.finish(live, 'failed', SHUTDOWN_NOTICE);
        }
        const running = [...this.running];
        for (const active of running) this.abort(active, 'shutdown');
        await Promise.all(running.map(({ settled }) => settleWithin(settled, STOP_SETTLE_MS)));
        for (const live of this.live.values()) this.forget(live);
        this.unsubscribe?.();
    }

    private abort(live: PendingTurn, cause: AbortCause): void {
        if (live.state === 'queued') {
            live.cause = cause;
            const index = this.queue.indexOf(live.id);
            if (index >= 0) this.queue.splice(index, 1);
            if (cause === 'shutdown') this.finish(live, 'failed', SHUTDOWN_NOTICE);
            else this.finish(live, 'cancelled', '');
            return;
        }
        if (live.state === 'running' && (!live.cause || cause === 'revoked')) {
            live.cause = cause;
            live.controller?.abort(new Error(`Turn ${cause}`));
        }
    }

    private mayStart(turn: PendingTurn): boolean {
        const spoken = turn.voice?.live === true;
        // "Stop" must not wait behind the work it is about.
        if (spoken && asksForSilence(turn.text)) return true;
        let beside = 0;
        for (const other of this.running) if ((other.voice?.live === true) === spoken) beside++;
        return beside < (spoken ? MAX_LIVE_TURNS : 1);
    }

    private pump(): void {
        if (this.stopped) return;
        for (const id of [...this.queue]) {
            const live = this.live.get(id);
            if (live && !this.mayStart(live)) continue;
            this.queue.splice(this.queue.indexOf(id), 1);
            if (!live) continue;
            this.running.add(live);
            live.settled = this.execute(live).finally(() => {
                this.running.delete(live);
                this.pump();
            });
        }
    }

    private progress(live: PendingTurn): LiveTurn {
        const shared = !live.isPrivate && !live.attachmentBytes;
        return {
            turnId: live.id,
            from: this.options.deviceName?.(live.deviceId),
            attachments: live.attachments,
            ...(!live.isPrivate && {
                step: (step) => this.setStep(live, step)
            }),
            ...(live.speech && { say: (text: string) => live.speech?.say(text) }),
            ...(shared && {
                tool: (name: string) => this.startTool(live, name),
                recent: (liveOnly = false, extended = false) => {
                    if (live.state !== 'running' || live.cause) return [];
                    try {
                        return this.store.recentMessages(live.id, liveOnly, extended);
                    } catch {
                        return [];
                    }
                }
            }),
            ...(!live.isPrivate && {
                trace: (stage: CoreStage, tool?: string) => {
                    if (live.state !== 'running' || live.cause) return;
                    if (shared) (live.stages ??= new Set()).add(stage);
                    this.options.diagnostics?.record(live.deviceId, live.id, 'core', stage, {
                        ms: performance.now() - live.admitted,
                        tool
                    });
                },
                complete: (metrics: CoreMetrics) => {
                    if (live.state === 'running' && !live.cause) {
                        live.metrics = metrics;
                        this.options.diagnostics?.record(
                            live.deviceId,
                            live.id,
                            'core',
                            'usage',
                            { ms: metrics.elapsedMs },
                            metrics
                        );
                    }
                }
            }),
            update: (event) => {
                if (live.state !== 'running' || live.cause) return;
                const { delta, activity, reset } = event;
                live.log?.update(event);
                if (reset) {
                    live.partial = undefined;
                    live.speech?.reset();
                }
                if (delta) live.speech?.write(delta);
                const remaining = MAX_PARTIAL_CHARS - (live.partial?.length ?? 0);
                if (delta && remaining > 0)
                    live.partial = (live.partial ?? '') + delta.slice(0, remaining);
                if (activity !== undefined)
                    live.activity = activity
                        .slice(0, MAX_ACTIVITY_CHARS)
                        .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
                        .trim();
            }
        };
    }

    private setStep(live: PendingTurn, step: Parameters<NonNullable<LiveTurn['step']>>[0]): void {
        if (live.state !== 'running' || live.cause) return;
        const tools = (live.tools ??= []);
        const known = tools.find(({ id }) => id === step.id);
        if (known) {
            Object.assign(known, step);
            if (step.state !== 'running')
                known.elapsedMs = Math.round(performance.now() - known.started);
        } else if (tools.length < MAX_TOOL_ACTIVITY)
            tools.push({ ...step, started: performance.now() });
        live.log?.step(step);
        live.speech?.step(step.id, step.name, step.state);
    }

    private startTool(live: PendingTurn, name: string): ToolActivityFinish {
        const ignore: ToolActivityFinish = () => undefined;
        if (
            !isToolActivityName(name) ||
            live.state !== 'running' ||
            live.cause ||
            (live.tools?.length ?? 0) >= MAX_TOOL_ACTIVITY
        )
            return ignore;
        const label = TOOL_ACTIVITY_LABELS[name as ToolActivityName];
        const tool: PendingTool = {
            id: `card_${live.tools?.length ?? 0}`,
            name,
            label,
            state: 'running',
            started: performance.now()
        };
        (live.tools ??= []).push(tool);
        live.log?.step({ id: tool.id, name, label, state: 'running' });
        return (state, summary) => {
            if (tool.state !== 'running' || live.state !== 'running') return;
            if (state !== 'done' && state !== 'failed') return;
            tool.state = state;
            tool.elapsedMs = Math.round(performance.now() - tool.started);
            if (isToolActivitySummary(summary)) tool.summary = summary;
            live.log?.step({
                id: tool.id,
                name,
                label,
                state,
                ...(tool.summary && { summary: tool.summary })
            });
        };
    }

    private async execute(live: PendingTurn): Promise<void> {
        if (!this.store.updateTurn(live.id, 'running', null)) {
            this.forget(live);
            return;
        }
        live.state = 'running';
        live.log?.start();
        if (!live.isPrivate)
            this.options.diagnostics?.record(live.deviceId, live.id, 'gateway', 'running', {
                ms: performance.now() - live.admitted
            });
        const controller = new AbortController();
        live.controller = controller;
        const timer = setTimeout(() => this.abort(live, 'timeout'), this.timeoutMs);
        timer.unref?.();
        try {
            const reply = await Promise.resolve().then(() =>
                this.run(
                    live.text,
                    controller.signal,
                    live.isPrivate,
                    live.isPrivate
                        ? undefined
                        : {
                              turnId: live.id,
                              committed: () => {
                                  live.committed = true;
                              }
                          },
                    live.voice,
                    this.progress(live)
                )
            );
            // Discard late model output, never a receipt for an already committed effect.
            if (live.cause && (!live.committed || live.cause === 'revoked'))
                this.finishAborted(live);
            else if (typeof reply !== 'string') {
                this.options.onError?.(
                    live.id,
                    new Error('Turn runner returned a non-string'),
                    live.isPrivate
                );
                this.finish(live, 'failed', FAILED_NOTICE);
            } else this.finish(live, 'done', reply);
        } catch (error) {
            if (live.cause) this.finishAborted(live);
            else {
                this.reportError(live, error);
                this.finish(live, 'failed', FAILED_NOTICE);
            }
        } finally {
            clearTimeout(timer);
        }
    }

    private reportError(live: PendingTurn, error: unknown): void {
        // A provider failure can echo the entire input, including base64 payloads.
        this.options.onError?.(
            live.id,
            live.isPrivate || live.attachmentBytes ? new Error(FAILED_NOTICE) : error,
            live.isPrivate
        );
    }

    private finishAborted(live: PendingTurn): void {
        if (live.cause === 'timeout') this.finish(live, 'failed', TIMEOUT_NOTICE);
        else if (live.cause === 'shutdown') this.finish(live, 'failed', SHUTDOWN_NOTICE);
        else this.finish(live, 'cancelled', '');
    }

    private finish(
        live: PendingTurn,
        state: Exclude<TurnState, 'queued' | 'running'>,
        text: string
    ) {
        try {
            const tools = live.isPrivate ? undefined : settledTools(live.tools, performance.now());
            this.store.updateTurn(live.id, state, text, tools);
        } catch (error) {
            // The store is closing; recovery on the next start marks the turn failed.
            this.reportError(live, error);
        }
        const elapsedMs = Math.round(performance.now() - live.admitted);
        if (state === 'done' && !live.isPrivate && !live.cause && !this.stopped) {
            if (live.metrics)
                this.latest.set(live.deviceId, { id: live.id, metrics: live.metrics });
            const route = !live.attachmentBytes && processingRoute(live);
            if (route) {
                this.provenance.set(`${live.id}.assistant`, {
                    deviceId: live.deviceId,
                    value: { route, elapsedMs }
                });
                if (this.provenance.size > MAX_RECENT_PROVENANCE)
                    this.provenance.delete(this.provenance.keys().next().value!);
            }
        }
        if (!live.isPrivate)
            this.options.diagnostics?.record(
                live.deviceId,
                live.id,
                'gateway',
                state === 'done' ? state : (live.cause ?? state),
                { ms: elapsedMs }
            );
        if (state === 'done') live.speech?.finish(text);
        else live.speech?.stop();
        live.state = state;
        live.result = text;
        live.log?.finish(state, text);
        if (!live.isPrivate || live.cause === 'revoked' || this.stopped) {
            this.forget(live);
            return;
        }
        this.clearInput(live);
        live.purgeTimer = setTimeout(() => this.forget(live), this.privateRetentionMs);
        live.purgeTimer.unref?.();
    }

    private clearInput(live: PendingTurn): void {
        this.bufferedAttachmentBytes -= live.attachmentBytes;
        live.attachmentBytes = 0;
        live.attachments = [];
        live.text = '';
        live.voice = undefined;
        live.controller = undefined;
        live.partial = undefined;
        live.activity = undefined;
        live.tools = undefined;
        live.speech = undefined;
    }

    private forget(live: PendingTurn): void {
        this.clearInput(live);
        live.privateMac = undefined;
        clearTimeout(live.purgeTimer);
        live.result = '';
        this.live.delete(live.id);
    }
}

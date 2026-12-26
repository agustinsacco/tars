import { randomUUID } from 'node:crypto';
import type { CoreStage } from '../gateway/diagnostics.js';
import type { Attachment, CoreMetrics } from '../gateway/gateway-types.js';
import type { AttachmentContext, TarsEvent, TarsOutputHandler } from '../types/index.js';
import { DLPService } from '../utils/dlp-service.js';
import { spanish } from '../utils/language.js';
import logger from '../utils/logger.js';
import { Approvals } from './approvals.js';
import {
    describeTool,
    finalTool,
    toolPreview,
    verdictFor,
    type Authority,
    type Origin
} from './policy.js';
import type { Supervisor } from './supervisor.js';
import {
    RunCancelledError,
    type GatedCall,
    type StatusUpdateHandler,
    type TarsEngine
} from './tars-engine.js';
import { ExecutionBusyError } from './execution-busy-error.js';
import { statements } from './memory-review.js';
import { alertOpener, APPROVED_OPENER, buildTurnContext, isTyped } from './turn-context.js';
import { TurnLog, type ToolStep, type TurnHandle, type TurnUpdate } from './turn-log.js';

export const OWNER_TURN_TIMEOUT_MS = 60 * 60_000;
/** A channel that does not answer must not keep the owner's conversation waiting. */
const ALERT_WAIT_MS = 60_000;
const RECORD_RETRY_MS = [1_000, 10_000, 60_000];
/** Typed messages that wait to be read for facts. The oldest is dropped first. */
const MAX_REVIEWS = 10;
const REVIEW_RETRY_MS = 1_000;
const NOT_RUN = 'Waiting for your OK';

/**
 * What a surface may ask for. There is no field for tools, prompts or limits, so a surface cannot
 * give TARS more or less ability. `authority` comes from the host adapter, never from a client.
 */
export interface TurnRequest {
    /** Client or channel message ID, so a retry is not a second turn. */
    readonly id: string;
    readonly text: string;
    /** What surfaces show instead of `text`, when the host added a header to it. */
    readonly shown?: string;
    readonly origin: Origin;
    readonly authority: Authority;
    /** Name of the sending device or host, for display. */
    readonly from?: string;
    readonly files?: readonly Attachment[];
    readonly attachments?: readonly AttachmentContext[];
    /** No history, memory, tools or record. */
    readonly private?: boolean;
    /** Private and guest turns only. */
    readonly instruction?: string;
    /** Tools the owner turned off for this kind of turn. The gate refuses them. */
    readonly disabledTools?: readonly string[];
    /** The owner spoke over the last reply and may have missed its end. */
    readonly interrupted?: boolean;
    /** The earlier message the owner replied to. Data, like anything quoted. */
    readonly replyTo?: string;
}

/** The owner turn the main model is on, for a voice that keeps the owner company meanwhile. */
export interface CurrentWork {
    readonly text: string;
    readonly activity?: string;
    /** How long it has been working on it. */
    readonly ms: number;
}

/** Receives safe progress: visible text, fixed labels and redacted steps. */
export interface TurnSink {
    update(event: TurnUpdate): void;
    step?(step: Omit<ToolStep, 'elapsedMs'>): void;
}

export interface TurnHooks {
    readonly signal?: AbortSignal;
    /** Set by the gateway, which opened the turn in the log when it was admitted. */
    readonly sink?: TurnSink;
    /** Redacted engine events, for a channel that renders its own reply. */
    readonly onEvent?: TarsOutputHandler;
    readonly onStatus?: StatusUpdateHandler;
    readonly trace?: (stage: CoreStage, tool?: string) => void;
    readonly onMetrics?: (metrics: CoreMetrics) => void;
}

export interface FinishedExchange {
    readonly text: string;
    readonly reply: string;
    readonly origin: Origin;
    readonly at?: number;
}

/** Something TARS tells the owner without being asked. */
export interface Announcement {
    /** Stable for the same news, so a retry is not a second message. */
    readonly id: string;
    readonly origin: Extract<Origin, 'pulse' | 'schedule'>;
    readonly message: string;
    /** The message with its full report, for the shared conversation. */
    readonly record: string;
}

function scrubEvent(event: TarsEvent): TarsEvent {
    return {
        ...event,
        ...(event.content !== undefined && {
            content:
                event.type === 'tool_response'
                    ? DLPService.scrubTextOrJson(event.content)
                    : DLPService.scrub(event.content)
        }),
        ...(event.error !== undefined && { error: DLPService.scrub(event.error) }),
        ...(event.toolArgs !== undefined && { toolArgs: DLPService.scrubDeep(event.toolArgs) })
    };
}

function resultText(content: string | undefined): string {
    if (!content) return '';
    try {
        const parsed: unknown = JSON.parse(content);
        const parts =
            typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'content') : null;
        if (Array.isArray(parts))
            return parts
                .map((part: unknown) =>
                    typeof part === 'object' && part !== null ? Reflect.get(part, 'text') : ''
                )
                .filter((text): text is string => typeof text === 'string')
                .join(' ');
    } catch {
        // Plain text is already a result.
    }
    return content;
}

/** Turns engine events into progress a surface may show. Reasoning and raw results stay here. */
export function turnReporter(
    sink: TurnSink,
    signal: AbortSignal | undefined,
    notes: ReadonlyMap<string, string> = new Map()
): (event: TarsEvent) => void {
    const quiet = new Map<string, boolean>();
    const steps = new Map<string, Omit<ToolStep, 'elapsedMs'>>();
    let pending = '';
    let preceding = '';
    let mode: 'idle' | 'thinking' | 'writing' = 'idle';
    return (event) => {
        if (signal?.aborted) return;
        if (event.type === 'thought') {
            if (mode !== 'thinking') sink.update({ thinking: true, activity: 'Thinking…' });
            mode = 'thinking';
            return;
        }
        if (event.type === 'tool_call' || event.type === 'tool_response') {
            const id = event.callId ?? '';
            mode = 'idle';
            pending = preceding = '';
            if (event.type === 'tool_call') {
                const tool = describeTool(event.toolName ?? '', event.toolArgs);
                const step = {
                    id,
                    name: tool.name,
                    label: tool.label,
                    ...(tool.detail && { detail: tool.detail }),
                    state: 'running' as const
                };
                quiet.set(id, tool.quiet);
                steps.set(id, step);
                sink.update({ reset: true, activity: `${tool.label}…`, thinking: false });
                sink.step?.(step);
                return;
            }
            const step = steps.get(id);
            if (step) {
                const note = notes.get(id);
                const preview = event.isError
                    ? undefined
                    : toolPreview(quiet.get(id) ?? true, resultText(event.content));
                sink.step?.({
                    ...step,
                    state: note ? 'done' : event.isError ? 'failed' : 'done',
                    ...(note && { summary: note }),
                    ...(preview && { preview })
                });
            }
            sink.update({ activity: 'Reviewing results…' });
            return;
        }
        if (event.type === 'text' && event.role === 'assistant' && event.content) {
            if (mode !== 'writing') sink.update({ activity: 'Writing…', thinking: false });
            mode = 'writing';
            pending += event.content;
            if (!/\s/.test(event.content)) return;
        } else if (event.type !== 'done') return;

        // A delta can end in the middle of a credential. Release only whole words,
        // retaining two words of lookbehind for `TOKEN = value`. PEM keys span
        // whitespace: leave everything from a possible header to the final reply.
        const end =
            event.type === 'done'
                ? pending.length
                : Math.max(pending.lastIndexOf(' '), pending.lastIndexOf('\n')) + 1;
        if (!end || pending.includes('-----BEGIN')) return;
        const complete = preceding + pending.slice(0, end);
        const delta = DLPService.scrub(complete).slice(DLPService.scrub(preceding).length);
        preceding = complete.trimEnd().split(/\s+/).slice(-2).join(' ') + ' ';
        pending = pending.slice(end);
        if (delta) sink.update({ delta });
    };
}

/** A model can say that a change is done while it waits. The host knows, so it says so. */
function stillWaiting(request: string, reply: string): string {
    if (/approv|\bscreen\b|aprob|apr(?:ue|ué)b|pantalla/iu.test(reply)) return reply;
    return `${reply.trimEnd()}\n\n${
        spanish(`${request} ${reply}`)
            ? 'Ese cambio todavía no se hizo. Apruébalo en pantalla.'
            : 'That change has not run yet. Approve it on screen.'
    }`;
}

/**
 * The one entrance to TARS for every surface. It owns who may do what, what is happening now and
 * what everyone sees. The supervisor below it owns order; the engine owns the model.
 */
export class Harness {
    public readonly log: TurnLog;
    private readonly approvals: Approvals;
    private readonly toReview: { id: string; text: string; at: Date }[] = [];
    private reviewing = false;
    private current?: { readonly id: string; readonly text: string; readonly since: number };

    public constructor(
        private readonly supervisor: Pick<
            Supervisor,
            'run' | 'withOwnerSession' | 'warm' | 'reviewMessage'
        >,
        private readonly engine: Pick<TarsEngine, 'executeApproved' | 'appendExchange'>,
        log?: TurnLog
    ) {
        this.log =
            log ??
            new TurnLog(Date.now, (error) =>
                logger.warn(
                    `Turn update failed: ${DLPService.scrub(error instanceof Error ? error.message : String(error))}`
                )
            );
        this.approvals = new Approvals((turnId, view) => this.log.setApproval(turnId, view));
    }

    /** Runs a turn and resolves with the redacted reply. */
    public async submit(turn: TurnRequest, hooks: TurnHooks = {}): Promise<string> {
        const isolated = turn.private === true || turn.authority === 'guest';
        const controller = new AbortController();
        const signals = [controller.signal, AbortSignal.timeout(OWNER_TURN_TIMEOUT_MS)];
        const signal = AbortSignal.any(hooks.signal ? [...signals, hooks.signal] : signals);
        const handle =
            isolated || hooks.sink
                ? undefined
                : this.log.open({
                      id: turn.id,
                      origin: turn.origin,
                      from: turn.from,
                      text: DLPService.scrub(turn.shown ?? turn.text),
                      files: turn.files?.map(({ name, mime }) => ({ name, mime })),
                      cancel: () => controller.abort()
                  });
        const sink = hooks.sink ?? handle;
        let saved = false;
        const notes = new Map<string, string>();
        const report = sink && turnReporter(sink, signal, notes);
        if (!isolated && this.log.running().some(({ id }) => id !== turn.id))
            sink?.update({ activity: 'Waiting for the current request…' });
        try {
            const answer = await this.supervisor.run({
                text: turn.text,
                origin: turn.origin,
                authority: turn.authority,
                private: turn.private,
                instruction: turn.instruction,
                interrupted: turn.interrupted,
                replyTo: turn.replyTo && DLPService.scrub(turn.replyTo),
                files: turn.files,
                attachments: turn.attachments,
                gate: (call) => this.gate(turn, call, notes),
                signal,
                onStart: () => {
                    this.current = {
                        id: turn.id,
                        text: isolated ? '' : turn.text,
                        since: performance.now()
                    };
                    handle?.start();
                    sink?.update({
                        activity: turn.files?.length ? 'Reading attachments…' : 'Working…'
                    });
                },
                onEvent: async (event) => {
                    report?.(event);
                    await hooks.onEvent?.(scrubEvent(event));
                },
                onSaved: (memory) => {
                    saved = true;
                    this.log.addSaved(turn.id, { ...memory, state: 'saved' });
                },
                onStatus: hooks.onStatus,
                trace: hooks.trace,
                onMetrics: hooks.onMetrics
            });
            const reply = this.approvals.waiting(turn.id)
                ? stillWaiting(turn.text, answer)
                : answer;
            handle?.finish('done', reply);
            if (!isolated && !saved && turn.authority === 'owner' && isTyped(turn.origin))
                this.review(turn.id, turn.text);
            return reply;
        } catch (error) {
            const cancelled = error instanceof RunCancelledError;
            handle?.finish(
                cancelled ? 'cancelled' : 'failed',
                cancelled ? '' : 'TARS could not complete this turn.'
            );
            throw error;
        } finally {
            if (this.current?.id === turn.id) this.current = undefined;
        }
    }

    /** Queues a typed message to be read for facts to keep. Its turn shows them when they are saved. */
    private review(id: string, message: string): void {
        const text = statements(message);
        if (!text) return;
        this.toReview.push({ id, text, at: new Date() });
        if (this.toReview.length > MAX_REVIEWS) this.toReview.shift();
        if (!this.reviewing) void this.reviewNext();
    }

    private async reviewNext(): Promise<void> {
        this.reviewing = true;
        try {
            for (let message; (message = this.toReview[0]);) {
                try {
                    for (const memory of await this.supervisor.reviewMessage(message))
                        this.log.addSaved(message.id, { ...memory, state: 'saved' });
                } catch (error) {
                    // The owner wrote again, or other work is waiting. This message keeps its place.
                    if (error instanceof ExecutionBusyError) {
                        await new Promise((resolve) =>
                            setTimeout(resolve, REVIEW_RETRY_MS).unref()
                        );
                        continue;
                    }
                    logger.warn(
                        `Message was not read for facts: ${DLPService.scrub(error instanceof Error ? error.message : String(error))}`
                    );
                }
                const index = this.toReview.indexOf(message);
                if (index >= 0) this.toReview.splice(index, 1);
            }
        } finally {
            this.reviewing = false;
        }
    }

    /** What the main model is doing now. An isolated turn shows only that it is busy. */
    public working(): CurrentWork | undefined {
        if (!this.current) return undefined;
        const { id, text, since } = this.current;
        return {
            text: DLPService.scrub(text),
            activity: this.log.get(id)?.activity,
            ms: performance.now() - since
        };
    }

    /** Called when a device opens TARS, so its first request does not wait for a cold model. */
    public warm(): void {
        void this.supervisor.warm();
    }

    /** The final check of one call. The model gets the reason, so it can say what is left to do. */
    private gate(
        turn: TurnRequest,
        call: GatedCall,
        notes: Map<string, string>
    ): string | undefined {
        if (turn.disabledTools?.includes(finalTool(call.name, call.args).name)) {
            notes.set(call.id, 'Turned off');
            return 'The owner turned this lookup off in Live settings. Say so.';
        }
        switch (verdictFor(turn.authority, call.name, call.args)) {
            case 'run':
                return undefined;
            case 'deny':
                notes.set(call.id, 'Not available here');
                return turn.authority === 'spoken'
                    ? 'Not available by voice. Tell the owner to ask in Chat, where you can do this.'
                    : 'Not available in this conversation.';
            case 'confirm':
                try {
                    this.approvals.request(turn.id, call.name, call.args);
                } catch (error) {
                    notes.set(call.id, 'Not prepared');
                    return error instanceof Error ? error.message : 'Not available.';
                }
                notes.set(call.id, NOT_RUN);
                return 'Not done yet. The exact action is now on the owner’s screen in the app and on Discord, with Approve and Decline. Say in one sentence what is waiting there. Do not repeat this call and do not say it is done.';
        }
    }

    /** Runs or drops a prepared call. The first answer from any surface wins. */
    public decide(id: string, decision: 'approve' | 'decline', origin: Origin): void {
        const call = this.approvals.decide(id, decision);
        if (!call) return;
        const { label } = call.view;
        const target = finalTool(call.toolName, call.args);
        const tool = describeTool(call.toolName, call.args);
        const handle = this.log.open({
            id: `approved_${randomUUID().replaceAll('-', '')}`,
            origin,
            text: `Approved: ${[label, tool.detail].filter(Boolean).join(' · ')}`
        });
        void this.runApproved(call.toolName, call.args, handle, origin, tool, target.name).catch(
            () => {
                this.log.setApproval(call.turnId, { ...call.view, state: 'failed' });
            }
        );
    }

    private async runApproved(
        toolName: string,
        args: unknown,
        handle: TurnHandle,
        origin: Origin,
        tool: ReturnType<typeof describeTool>,
        name: string
    ): Promise<void> {
        const step = {
            id: handle.id,
            name: tool.name,
            label: tool.label,
            ...(tool.detail && { detail: tool.detail })
        };
        try {
            await this.supervisor.withOwnerSession(async (sessionId, signal) => {
                handle.start();
                handle.step({ ...step, state: 'running' });
                let outcome: { text: string; failed: boolean };
                try {
                    outcome = await this.engine.executeApproved(toolName, args, signal);
                } catch (error) {
                    outcome = {
                        text: DLPService.scrub(
                            error instanceof Error ? error.message : String(error)
                        ),
                        failed: true
                    };
                }
                const short = outcome.text.slice(0, 1_000).trim();
                const reply = outcome.failed
                    ? `That did not work: ${short || 'no reason was given.'}`
                    : `Done.${short ? ` ${short}` : ''}`;
                handle.step({ ...step, state: outcome.failed ? 'failed' : 'done' });
                // Record before the surfaces see it, so a quick follow-up has the result.
                await this.engine.appendExchange(sessionId, {
                    user: `${APPROVED_OPENER} ${name} ${DLPService.scrubTextOrJson(JSON.stringify(args)).slice(0, 2_000)}`,
                    context: buildTurnContext({ origin, at: new Date() }),
                    assistant: reply
                });
                handle.finish(outcome.failed ? 'failed' : 'done', reply);
                if (outcome.failed) throw new Error('Approved call failed');
            });
        } catch (error) {
            handle.finish('failed', 'That action did not run.');
            throw error;
        }
    }

    /**
     * Adds an exchange that finished without the shared session, such as a fast voice reply, so
     * the next turn on any surface knows about it. Order follows the call order.
     */
    public record({ text, reply, origin, at = Date.now() }: FinishedExchange): Promise<void> {
        return this.supervisor
            .withOwnerSession((sessionId) =>
                this.engine.appendExchange(sessionId, {
                    user: DLPService.scrub(text),
                    context: buildTurnContext({ origin, at: new Date(at) }),
                    assistant: reply,
                    at
                })
            )
            .catch((error: unknown) => {
                logger.warn(
                    `Voice exchange was not added to the shared conversation: ${DLPService.scrub(error instanceof Error ? error.message : String(error))}`
                );
            });
    }

    /**
     * Sends an alert and makes it part of the shared conversation on every surface, so "I paid it"
     * has something to refer to. The place in the conversation is taken before the alert goes out:
     * a reply can only come after it. When `send` fails, nothing claims that it was sent. It resolves
     * when the alert is out, also while a long turn still holds the conversation.
     */
    public async announce(alert: Announcement, send: () => Promise<void>): Promise<void> {
        if (this.log.has(alert.id)) return;
        let settle: (sent: boolean) => void = () => undefined;
        const sent = new Promise<boolean>((resolve) => {
            settle = resolve;
        });
        const timer = setTimeout(() => settle(false), ALERT_WAIT_MS);
        const record = async (sessionId: string): Promise<true> => {
            await this.engine.appendExchange(sessionId, {
                user: alertOpener(
                    alert.origin === 'pulse'
                        ? 'You checked something on your own.'
                        : 'A scheduled task or worker reported.'
                ),
                context: buildTurnContext({ origin: alert.origin, at: new Date() }),
                assistant: alert.record
            });
            return true;
        };
        const recorded = this.supervisor
            .withOwnerSession(async (sessionId) => (await sent) && record(sessionId))
            .catch(() => false);
        try {
            await send();
        } catch (error) {
            settle(false);
            throw error;
        } finally {
            clearTimeout(timer);
        }
        settle(true);
        void recorded.then((done) => (done ? undefined : this.recordLater(record)));
        const handle = this.log.open({ id: alert.id, origin: alert.origin, text: '' });
        handle.finish('done', DLPService.scrub(alert.message));
    }

    /** The alert is out, but the conversation was full or the alert took too long to send. */
    private async recordLater(record: (sessionId: string) => Promise<true>): Promise<void> {
        let reason: unknown;
        for (const delayMs of RECORD_RETRY_MS) {
            await new Promise((resolve) => setTimeout(resolve, delayMs).unref());
            try {
                await this.supervisor.withOwnerSession(record);
                return;
            } catch (error) {
                reason = error;
            }
        }
        logger.warn(
            `Alert was not added to the shared conversation: ${DLPService.scrub(reason instanceof Error ? reason.message : String(reason))}`
        );
    }

    public stop(): void {
        this.toReview.length = 0;
        this.approvals.stop();
    }
}

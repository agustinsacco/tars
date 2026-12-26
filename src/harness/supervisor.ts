import { ExecutionBusyError, SUPERVISOR_BUSY_MESSAGE } from './execution-busy-error.js';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
    RunCancelledError,
    type EngineRunOptions,
    type TarsEngine,
    type StatusUpdateHandler
} from './tars-engine.js';
import { type SessionManager } from './session-manager.js';
import type { Attachment, CoreMetrics } from '../gateway/gateway-types.js';
import type { CoreStage } from '../gateway/diagnostics.js';
import { type TarsOutputHandler, type AttachmentContext } from '../types/index.js';
import { describeTool, verdictFor, type Authority, type Origin } from './policy.js';
import {
    asksForThought,
    FILE_HINT,
    INTERRUPTED_HINT,
    isTyped,
    replyHint,
    VOICE_HINT
} from './turn-context.js';
import { memoryRequest, onMemorySaved, type SavedMemory } from './tools/ledger-memory-tools.js';
import logger from '../utils/logger.js';
import { Config } from '../config/config.js';
import { MemoryManager } from '../memory/memory-manager.js';
import { DLPService } from '../utils/dlp-service.js';

const BACKGROUND_SESSION_ID = '00000000-0000-4000-8000-000000000001';

/** Owner turns that may wait behind the active run before new ones are refused. */
const OWNER_QUEUE_LIMIT = 8;
/** Background runs that may wait; more are refused as busy. */
const BACKGROUND_QUEUE_LIMIT = 4;
/** A queued background run that cannot start within this time is refused as busy. */
const BACKGROUND_QUEUE_WAIT_MS = 10 * 60 * 1000;
const BACKGROUND_DEADLINE_MS = 60 * 60 * 1000;
const WORKER_EVENT_DEADLINE_MS = 5 * 60 * 1000;
const REVIEW_DEADLINE_MS = 60_000;
/** Opening the app checks voice often. One warm-up covers all of those checks. */
const WARM_INTERVAL_MS = 60_000;
const WARM_DEADLINE_MS = 60_000;

export type RunPriority = 'owner' | 'background';

/** One owner-lane turn. Surfaces reach it through the harness, which sets `authority` and `gate`. */
export interface OwnerTurn {
    readonly text: string;
    readonly origin: Origin;
    readonly authority: Authority;
    /** Isolated: no history, memory, tools or record. */
    readonly private?: boolean;
    /** Isolated turns only: how to answer without any context. */
    readonly instruction?: string;
    /** The owner spoke over the last reply. */
    readonly interrupted?: boolean;
    /** The earlier message this one answers, when the owner used Reply. */
    readonly replyTo?: string;
    /** Files the channel saved on disk. */
    readonly attachments?: readonly AttachmentContext[];
    /** Files held in memory. Their contents are never stored. */
    readonly files?: readonly Attachment[];
    readonly gate?: EngineRunOptions['gate'];
    readonly signal?: AbortSignal;
    /** Raw events. The harness redacts them before a surface sees anything. */
    readonly onEvent?: TarsOutputHandler;
    readonly onStatus?: StatusUpdateHandler;
    /** Fires when the turn gets the lane. */
    readonly onStart?: () => void;
    /** Fires for each memory that was saved without asking. */
    readonly onSaved?: (memory: SavedMemory) => void;
    readonly trace?: (stage: CoreStage, tool?: string) => void;
    readonly onMetrics?: (metrics: CoreMetrics) => void;
}

export interface BackgroundTaskOptions {
    readonly origin?: Extract<Origin, 'schedule' | 'pulse'>;
    /**
     * An arriving owner turn aborts this run if it has not started a tool;
     * the run then rejects with ExecutionBusyError. Defaults to false.
     */
    readonly preemptible?: boolean;
    readonly signal?: AbortSignal;
    /** Execution deadline once the run starts. Defaults to 60 minutes. */
    readonly timeoutMs?: number;
    /** What memory is searched for: the owner's directive, without the host's instructions. */
    readonly about?: string;
    /** Hears the name of each tool that the run calls. */
    readonly onTool?: (name: string) => void;
}

interface ActiveRun {
    readonly priority: RunPriority;
    readonly controller: AbortController;
    readonly preemptible: boolean;
    /** Set once a tool starts; an effect may have committed, so no preemption. */
    effectStarted: boolean;
    preempted: boolean;
}

interface QueuedRun {
    readonly run: ActiveRun;
    readonly start: () => void;
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Scheduled work reads and acts, but the scheduler alone reports to the owner. */
function automationGate(call: { name: string; args: unknown }): string | undefined {
    return verdictFor('automation', call.name, call.args) === 'run'
        ? undefined
        : 'Not available to scheduled work. Put what the owner should know in your result; the scheduler reports it.';
}

/**
 * Tars Supervisor - Core Orchestrator
 * Handles session management and Tars Engine execution.
 *
 * Two lanes. Owner turns run one at a time on the shared session, in order. Background work has
 * its own lane and session: before each model request it waits until no owner turn is running, so
 * the owner waits for one model step at most. Every run owns an AbortController linked to the
 * caller's signal.
 */
export class Supervisor extends EventEmitter {
    private readonly config: Config;
    public readonly memory: MemoryManager;
    private processingSince: number | null = null;
    private active: ActiveRun | null = null;
    private background: ActiveRun | null = null;
    private readonly ownerQueue: QueuedRun[] = [];
    private readonly backgroundQueue: QueuedRun[] = [];
    private warmedAt = -Infinity;

    constructor(
        private readonly tarsEngine: TarsEngine,
        private readonly sessionManager: SessionManager
    ) {
        super();
        this.config = Config.getInstance();
        this.memory = new MemoryManager(this.config);
    }

    /**
     * Runs one owner turn and resolves with the reply. It waits behind earlier owner turns and is
     * refused with the busy message only when that queue is full. Rejects with RunCancelledError
     * when the signal aborts, and with a scrubbed error on failure.
     */
    public async run(turn: OwnerTurn): Promise<string> {
        if (this.ownerQueue.length >= OWNER_QUEUE_LIMIT) {
            throw new Error(SUPERVISOR_BUSY_MESSAGE);
        }
        const isolated = turn.private === true || turn.authority === 'guest';
        try {
            if (!isolated) turn.trace?.('waiting');
            const reply = await this.withRunSlot('owner', turn.signal, false, (run) => {
                turn.onStart?.();
                if (isolated) return this.executeIsolated(turn, run);
                return onMemorySaved(
                    (memory) => turn.onSaved?.(memory),
                    () => this.executeOwnerTurn(turn, run)
                );
            });
            return DLPService.scrub(reply);
        } catch (error: unknown) {
            if (error instanceof RunCancelledError) throw error;
            const errorMessage = DLPService.scrub(getErrorMessage(error));
            if (!isolated) logger.error(`❌ Supervisor execution error: ${errorMessage}`);
            throw new Error(errorMessage);
        }
    }

    /**
     * Does host work on the shared session in the owner lane: records an exchange another part of
     * TARS already finished, or runs a call the owner approved. It needs no model, so background
     * work goes on beside it.
     */
    public withOwnerSession<T>(
        work: (sessionId: string, signal: AbortSignal) => Promise<T>,
        signal?: AbortSignal
    ): Promise<T> {
        return this.withRunSlot(
            'owner',
            signal,
            false,
            async (run) => {
                const known = await this.sessionManager.load();
                const sessionId = known ?? randomUUID();
                if (!known) await this.sessionManager.save(sessionId);
                return work(sessionId, run.controller.signal);
            },
            false
        );
    }

    /**
     * Gets the shared conversation ready in a local model's prompt cache. After other work used the
     * model, reading it again can take ten seconds, which the owner would hear as silence. It never
     * takes a lane: a real turn that arrives meanwhile needs the same prefix.
     */
    public async warm(): Promise<void> {
        const now = performance.now();
        if (this.active !== null || now - this.warmedAt < WARM_INTERVAL_MS) return;
        this.warmedAt = now;
        try {
            const sessionId = await this.sessionManager.load();
            if (!sessionId) return;
            if (await this.tarsEngine.warm(sessionId, AbortSignal.timeout(WARM_DEADLINE_MS)))
                logger.info(
                    `🔥 Shared conversation ready in ${Math.round(performance.now() - now)}ms`
                );
        } catch (error: unknown) {
            logger.debug(`Warm-up skipped: ${DLPService.scrub(getErrorMessage(error))}`);
        }
    }

    /**
     * Runs scheduled work with the owner's tools, skills and memory, in the background lane. The
     * policy gate keeps it from messaging the owner or saving memories. It sees the end of the
     * shared conversation as data, so it does not contradict what the owner said, and stores
     * nothing in it. Refused with ExecutionBusyError when the background queue is full or the run
     * cannot start in time.
     */
    public async executeTask(prompt: string, options: BackgroundTaskOptions = {}): Promise<string> {
        logger.info(`⚙️ Executing background task...`);
        const recent = await this.recentConversation();
        try {
            return await this.executeBackground(
                prompt,
                {
                    gate: automationGate,
                    context: this.tarsEngine.turnContext(options.about ?? prompt, {
                        origin: options.origin ?? 'schedule',
                        at: new Date(),
                        hints: recent ? [recent] : []
                    })
                },
                {
                    signal: options.signal,
                    preemptible: options.preemptible ?? false,
                    timeoutMs: options.timeoutMs ?? BACKGROUND_DEADLINE_MS,
                    onTool: options.onTool
                }
            );
        } catch (error: unknown) {
            if (error instanceof ExecutionBusyError) {
                logger.warn('⚠️ Supervisor is busy, skipping background task');
            } else {
                const errorMessage = DLPService.scrub(getErrorMessage(error));
                logger.error(`❌ Background task failed: ${errorMessage}`);
            }
            throw error;
        }
    }

    private async recentConversation(): Promise<string> {
        try {
            const sessionId = await this.sessionManager.load();
            return sessionId ? await this.tarsEngine.recentConversation(sessionId) : '';
        } catch (error: unknown) {
            logger.warn(
                `⚠️ Recent conversation not available to background work: ${DLPService.scrub(getErrorMessage(error))}`
            );
            return '';
        }
    }

    /**
     * Saves the lasting facts of a message the owner typed, in the background lane. An owner turn
     * goes first: the review then rejects with ExecutionBusyError and the caller tries again.
     */
    public reviewMessage(message: {
        readonly id: string;
        readonly text: string;
        readonly at: Date;
    }): Promise<SavedMemory[]> {
        return this.withRunSlot('background', undefined, true, async (run) => {
            try {
                await this.ownerIdle(run.controller.signal);
                return await this.tarsEngine.reviewMessage(
                    message,
                    AbortSignal.any([
                        run.controller.signal,
                        AbortSignal.timeout(REVIEW_DEADLINE_MS)
                    ])
                );
            } catch (error: unknown) {
                if (run.preempted) throw new ExecutionBusyError();
                throw error;
            }
        });
    }

    /**
     * Worker messages are not owner instructions. Plan-only, no tools.
     * An arriving owner turn preempts it; the preempted or unstartable event
     * rejects with ExecutionBusyError so the caller defers it.
     */
    public async executeWorkerEvent(prompt: string): Promise<string> {
        return this.executeBackground(
            prompt,
            { allowedToolNames: [], recallWorkspace: false },
            { preemptible: true, timeoutMs: WORKER_EVENT_DEADLINE_MS }
        );
    }

    private async executeOwnerTurn(turn: OwnerTurn, run: ActiveRun): Promise<string> {
        logger.info(`🤖 Supervisor processing request (${turn.text.length} characters)`);
        const signal = run.controller.signal;
        const started = performance.now();
        let firstTextMs: number | undefined;
        turn.trace?.('acquired');

        // Get or create session asynchronously
        let sessionIdToUse: string | null = await this.sessionManager.load();

        // Track user activity for idle suppression
        await this.sessionManager.touchActivity();

        // Proactive compression check before run starts
        if (sessionIdToUse) {
            await this.performCompressionIfNeeded(sessionIdToUse, false, signal);
            turn.trace?.('context');
        }

        // Built once, so a retry sends the same bytes.
        const context = this.tarsEngine.turnContext(turn.text, {
            origin: turn.origin,
            at: new Date(),
            hints: [
                ...(turn.origin === 'voice' ? [VOICE_HINT] : []),
                ...(turn.interrupted ? [INTERRUPTED_HINT] : []),
                ...(turn.replyTo ? [replyHint(turn.replyTo)] : []),
                ...(turn.files?.length || turn.attachments?.length ? [FILE_HINT] : [])
            ]
        });
        turn.trace?.('recall');

        let toolCallCount = 0;
        const callIdToNameMap = new Map<string, string>();

        // Run Tars CLI with context overflow retry logic
        let retryCount = 0;
        const maxRetries = 2;
        let reply = '';

        while (true) {
            const toolCallsBeforeAttempt = toolCallCount;
            try {
                reply = await this.tarsEngine.run(
                    turn.text,
                    async (event) => {
                        // Learn session ID from Tars CLI if it was newly generated
                        if (event.sessionId && !sessionIdToUse) {
                            sessionIdToUse = event.sessionId;
                            await this.sessionManager.save(sessionIdToUse);
                        }

                        if (event.type === 'tool_call' || event.type === 'tool_response')
                            turn.trace?.(
                                event.type === 'tool_call' ? 'tool_start' : 'tool_end',
                                event.toolName
                            );
                        // Log all tool calls for observability
                        if (event.type === 'tool_call' && event.toolName) {
                            run.effectStarted = true;
                            toolCallCount++;
                            if (event.callId) {
                                callIdToNameMap.set(event.callId, event.toolName);
                            }

                            logger.info(`🛠️  [Tool #${toolCallCount}] ${event.toolName}`);
                            if (!turn.files?.length) {
                                const argsPreview = JSON.stringify(
                                    DLPService.scrubDeep(event.toolArgs ?? {})
                                );
                                const truncatedArgs =
                                    argsPreview.length > 150
                                        ? argsPreview.substring(0, 150) + '...'
                                        : argsPreview;
                                logger.info(`   📥 Input: ${truncatedArgs}`);
                            }
                        }

                        // Log tool responses
                        if (
                            !turn.files?.length &&
                            event.type === 'tool_response' &&
                            event.toolName
                        ) {
                            const toolName = callIdToNameMap.get(event.toolName) || 'unknown_tool';
                            const content = DLPService.scrubTextOrJson(event.content || '');

                            let summary = '';
                            if (content.startsWith('[') || content.startsWith('{')) {
                                try {
                                    const parsed = JSON.parse(content);
                                    if (Array.isArray(parsed)) {
                                        summary = ` -> ${parsed.length} results found`;
                                    }
                                } catch {
                                    // Non-JSON output has no structured result count.
                                }
                            }

                            const preview = content.substring(0, 100).replace(/\n/g, ' ').trim();
                            logger.info(`✅ [Tool] ${toolName}${summary}`);
                            logger.info(
                                `   📤 Output: ${preview}${content.length > 100 ? '...' : ''} (${content.length} chars)`
                            );
                        }

                        // Extract data for session tracking. Compression is checked at
                        // the START of each user request, not after every turn within a
                        // request, to avoid interrupting multi-turn tasks.
                        if (event.type === 'done' && event.usageStats) {
                            await this.sessionManager.updateUsage(event.usageStats);
                        }
                        if (
                            event.type === 'text' &&
                            event.role === 'assistant' &&
                            event.content &&
                            firstTextMs === undefined
                        ) {
                            firstTextMs = Math.round(performance.now() - started);
                            turn.trace?.('first_text');
                        }
                        if (event.type === 'done' && event.usageStats && !signal.aborted) {
                            const { inputTokens, outputTokens, cachedTokens } = event.usageStats;
                            const metrics: CoreMetrics = {
                                mode: turn.origin === 'voice' ? 'voice' : 'text',
                                elapsedMs: Math.round(performance.now() - started),
                                firstTextMs,
                                inputTokens,
                                cachedTokens,
                                outputTokens,
                                toolCalls: toolCallCount
                            };
                            turn.onMetrics?.(metrics);
                            logger.info(
                                '[Core] ' + JSON.stringify({ origin: turn.origin, ...metrics })
                            );
                        }
                        await turn.onEvent?.(event);
                    },
                    sessionIdToUse || undefined,
                    turn.attachments ? [...turn.attachments] : undefined,
                    turn.onStatus,
                    {
                        signal,
                        context,
                        gate: turn.gate,
                        files: turn.files,
                        ...(turn.origin === 'voice' &&
                            !asksForThought(turn.text) && { withoutThinking: true }),
                        // Only the owner's typed words save a memory at once. Speech can be
                        // misheard and another agent writes relay messages: both only suggest.
                        memoryRequest:
                            turn.authority === 'owner' && isTyped(turn.origin)
                                ? memoryRequest(turn.text)
                                : undefined
                    }
                );
                break;
            } catch (error: unknown) {
                const isContextOverflow = getErrorMessage(error).includes(
                    'exceeds the available context size'
                );
                // A retry resends the prompt, so it is only safe when the failed
                // attempt started no tool: otherwise its effects would be replayed.
                const attemptStartedTool = toolCallCount > toolCallsBeforeAttempt;

                if (
                    isContextOverflow &&
                    retryCount < maxRetries &&
                    !attemptStartedTool &&
                    !signal.aborted &&
                    sessionIdToUse
                ) {
                    retryCount++;
                    turn.trace?.('retry');
                    logger.info(
                        `🔄 Context overflow detected (attempt ${retryCount}/${maxRetries}). Triggering compression and retry...`
                    );

                    // Force compression
                    await this.performCompressionIfNeeded(sessionIdToUse, true, signal);

                    // Small delay before retry
                    await new Promise((resolve) => setTimeout(resolve, 500));
                    if (signal.aborted) throw new RunCancelledError();
                    continue;
                }

                // Not a retryable context overflow, cancelled, or max retries reached
                throw error;
            }
        }

        return reply;
    }

    /** Private or guest turn: nothing is read from or written to storage. */
    private executeIsolated(turn: OwnerTurn, run: ActiveRun): Promise<string> {
        return this.tarsEngine.run(
            turn.text,
            async (event) => {
                await turn.onEvent?.(event);
            },
            randomUUID(),
            undefined,
            undefined,
            {
                ephemeral: true,
                allowedToolNames: [],
                recallWorkspace: false,
                modelRole: 'chat',
                signal: run.controller.signal,
                files: turn.files,
                extraSystemInstruction: [turn.instruction, turn.files?.length && FILE_HINT]
                    .filter(Boolean)
                    .join('\n')
            }
        );
    }

    private executeBackground(
        prompt: string,
        engineOptions: Pick<
            EngineRunOptions,
            'gate' | 'context' | 'allowedToolNames' | 'recallWorkspace'
        >,
        runOptions: {
            signal?: AbortSignal;
            preemptible: boolean;
            timeoutMs: number;
            onTool?: (name: string) => void;
        }
    ): Promise<string> {
        return this.withRunSlot(
            'background',
            runOptions.signal,
            runOptions.preemptible,
            async (run) => {
                const deadline = AbortSignal.timeout(runOptions.timeoutMs);
                try {
                    return await this.tarsEngine.run(
                        prompt,
                        (event) => {
                            if (event.type !== 'tool_call') return;
                            run.effectStarted = true;
                            const { name } = describeTool(event.toolName ?? '', event.toolArgs);
                            runOptions.onTool?.(name);
                            // The name only. Nobody is watching this run, so the log shows its steps.
                            logger.info(`🛠️  [Background] ${name}`);
                        },
                        BACKGROUND_SESSION_ID,
                        undefined,
                        undefined,
                        {
                            ...engineOptions,
                            ephemeral: true,
                            modelRole: 'background',
                            beforeRequest: (signal) => this.ownerIdle(signal),
                            signal: AbortSignal.any([run.controller.signal, deadline])
                        }
                    );
                } catch (error: unknown) {
                    if (run.preempted) throw new ExecutionBusyError();
                    if (deadline.aborted && !run.controller.signal.aborted) {
                        throw new Error(
                            `Background run exceeded its ${Math.ceil(runOptions.timeoutMs / 60_000)}-minute deadline`
                        );
                    }
                    throw error;
                }
            }
        );
    }

    /**
     * Runs `work` in the single execution slot. Starts immediately when idle,
     * otherwise waits in its priority queue. The caller's signal cancels the
     * run while queued (RunCancelledError) or aborts it while running.
     */
    private async withRunSlot<T>(
        priority: RunPriority,
        signal: AbortSignal | undefined,
        preemptible: boolean,
        work: (run: ActiveRun) => Promise<T>,
        usesModel = true
    ): Promise<T> {
        if (signal?.aborted) throw new RunCancelledError();
        const run: ActiveRun = {
            priority,
            controller: new AbortController(),
            preemptible,
            effectStarted: false,
            preempted: false
        };
        // Queues are only non-empty while their lane is active, so an idle lane is free.
        if (priority === 'owner' && usesModel) this.preemptBackground();
        if ((priority === 'owner' ? this.active : this.background) === null) this.activate(run);
        else await this.enqueue(run, signal);

        const cancel = (): void => run.controller.abort(signal?.reason);
        signal?.addEventListener('abort', cancel, { once: true });
        try {
            if (signal?.aborted) throw new RunCancelledError();
            return await work(run);
        } finally {
            signal?.removeEventListener('abort', cancel);
            this.finishRun(run);
        }
    }

    private enqueue(run: ActiveRun, signal: AbortSignal | undefined): Promise<void> {
        const isOwner = run.priority === 'owner';
        const queue = isOwner ? this.ownerQueue : this.backgroundQueue;
        if (queue.length >= (isOwner ? OWNER_QUEUE_LIMIT : BACKGROUND_QUEUE_LIMIT)) {
            return Promise.reject(
                isOwner ? new Error(SUPERVISOR_BUSY_MESSAGE) : new ExecutionBusyError()
            );
        }
        return new Promise<void>((resolve, reject) => {
            let timer: NodeJS.Timeout | undefined;
            const cleanup = (): void => {
                signal?.removeEventListener('abort', onAbort);
                if (timer) clearTimeout(timer);
            };
            const leave = (error: Error): void => {
                const index = queue.indexOf(entry);
                if (index < 0) return;
                queue.splice(index, 1);
                cleanup();
                reject(error);
            };
            const onAbort = (): void => leave(new RunCancelledError());
            const entry: QueuedRun = {
                run,
                start: () => {
                    cleanup();
                    this.activate(run);
                    resolve();
                }
            };
            queue.push(entry);
            signal?.addEventListener('abort', onAbort, { once: true });
            if (!isOwner) {
                timer = setTimeout(() => leave(new ExecutionBusyError()), BACKGROUND_QUEUE_WAIT_MS);
                timer.unref?.();
            }
        });
    }

    /** Resolves when no owner turn is running. Background work calls it before each model request. */
    private async ownerIdle(signal?: AbortSignal): Promise<void> {
        while (this.active !== null) {
            signal?.throwIfAborted();
            await new Promise<void>((resolve) => {
                const done = () => {
                    this.off('owner-idle', done);
                    signal?.removeEventListener('abort', done);
                    resolve();
                };
                this.on('owner-idle', done);
                signal?.addEventListener('abort', done, { once: true });
            });
        }
        signal?.throwIfAborted();
    }

    /** An owner turn stops background work that can start again and has not started a tool. */
    private preemptBackground(): void {
        const run = this.background;
        if (!run || !run.preemptible || run.effectStarted || run.preempted) return;
        run.preempted = true;
        logger.info('⏸️ Owner turn waiting; preempting background run before any tool started');
        run.controller.abort(new ExecutionBusyError());
    }

    private activate(run: ActiveRun): void {
        if (run.priority === 'background') {
            this.background = run;
            return;
        }
        this.active = run;
        this.processingSince = Date.now();
    }

    private finishRun(run: ActiveRun): void {
        if (run.priority === 'background') {
            if (this.background !== run) return;
            this.background = null;
            this.backgroundQueue.shift()?.start();
        } else {
            if (this.active !== run) return;
            this.active = null;
            this.processingSince = null;
            const next = this.ownerQueue.shift();
            if (next) next.start();
            else this.emit('owner-idle');
        }
        // Listeners check the lane they need again, so a wake while background work runs is harmless.
        if (this.active === null) this.emit('idle');
    }

    /**
     * Checks if the session needs compression and performs it silently.
     * Compression happens transparently without interrupting the user experience.
     */
    private async performCompressionIfNeeded(
        sessionIdToUse: string,
        force: boolean,
        signal: AbortSignal
    ): Promise<void> {
        if (
            force ||
            this.sessionManager.needsCompression(
                this.config.contextWindowTokens,
                this.config.compressionThreshold
            )
        ) {
            logger.info('[Supervisor] Context threshold exceeded — triggering silent compression');

            // Silent compression - no user-facing messages
            // This keeps the user experience smooth during multi-turn tasks

            try {
                const didCompress = await this.tarsEngine.compressSession(
                    force,
                    sessionIdToUse,
                    signal
                );

                if (didCompress) {
                    await this.sessionManager.recordCompression();
                    logger.info('[Supervisor] Session memory compacted silently');
                }
            } catch (error: unknown) {
                logger.warn(`[Supervisor] Compression failed: ${getErrorMessage(error)}`);
            }
        }
        if (signal.aborted) throw new RunCancelledError();
    }

    /** True while any run is active; queued runs exist only behind an active one. */
    public isBusy(): boolean {
        return this.active !== null || this.background !== null;
    }

    /** True while an owner turn is running. Scheduled work does not delay the owner or the relay. */
    public isOwnerBusy(): boolean {
        return this.active !== null;
    }

    /**
     * Reports an unexpectedly long-running request without unlocking it.
     * Clearing a live request would allow concurrent agents to mutate one session.
     */
    public hasStaleRun(maxAgeMs: number): boolean {
        if (this.processingSince === null) return false;
        return Date.now() - this.processingSince > maxAgeMs;
    }
}

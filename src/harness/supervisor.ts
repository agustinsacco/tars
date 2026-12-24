import { ExecutionBusyError, SUPERVISOR_BUSY_MESSAGE } from './execution-busy-error.js';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { type AgentTool } from '@earendil-works/pi-agent-core';
import { RunCancelledError, type TarsEngine, type StatusUpdateHandler } from './tars-engine.js';
import { type SessionManager } from './session-manager.js';
import type { LiveTurn } from '../gateway/gateway-types.js';
import { type TarsOutputHandler, type AttachmentContext, type TarsEvent } from '../types/index.js';
import type { CoreContext } from '../supervisor/core-context.js';
import logger from '../utils/logger.js';
import { Config } from '../config/config.js';
import { MemoryManager } from '../memory/memory-manager.js';
import { DLPService } from '../utils/dlp-service.js';

const BACKGROUND_SESSION_ID = '00000000-0000-4000-8000-000000000001';

/**
 * Tools a background run may use. Read-only network lookups only: no shell,
 * file access, routed MCP extensions or MCP tools that can mutate state.
 * Notifications and the memory tool are added only when a caller allows them.
 */
export const BACKGROUND_TOOL_NAMES: readonly string[] = ['web_search', 'fetch_page'];

/** Owner turns that may wait behind the active run before new ones are refused. */
const OWNER_QUEUE_LIMIT = 8;
/** Background runs that may wait; more are refused as busy. */
const BACKGROUND_QUEUE_LIMIT = 4;
/** A queued background run that cannot start within this time is refused as busy. */
const BACKGROUND_QUEUE_WAIT_MS = 10 * 60 * 1000;
const BACKGROUND_DEADLINE_MS = 20 * 60 * 1000;
const WORKER_EVENT_DEADLINE_MS = 5 * 60 * 1000;

export type RunPriority = 'owner' | 'background';

export interface SupervisorRunOptions {
    readonly isolated?: boolean;
    /** Cancels the turn while it is queued or running. */
    readonly signal?: AbortSignal;
}

export interface BackgroundTaskOptions {
    readonly allowNotifications?: boolean;
    readonly allowMemoryWrites?: boolean;
    /** Narrows the background allowlist. Names outside it are ignored, never added. */
    readonly allowedToolNames?: readonly string[];
    /**
     * An arriving owner turn aborts this run if it has not started a tool;
     * the run then rejects with ExecutionBusyError. Defaults to false.
     */
    readonly preemptible?: boolean;
    readonly signal?: AbortSignal;
    /** Execution deadline once the run starts. Defaults to 20 minutes. */
    readonly timeoutMs?: number;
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

function getStringProperty(value: unknown, property: string): string | undefined {
    if (typeof value !== 'object' || value === null) return undefined;
    const candidate = Reflect.get(value, property);
    return typeof candidate === 'string' ? candidate : undefined;
}

function scrubEvent(event: TarsEvent): TarsEvent {
    const scrubbedEvent: TarsEvent = { ...event };
    if (event.content !== undefined) {
        scrubbedEvent.content =
            event.type === 'tool_response'
                ? DLPService.scrubTextOrJson(event.content)
                : DLPService.scrub(event.content);
    }
    if (event.error !== undefined) scrubbedEvent.error = DLPService.scrub(event.error);
    if (event.toolArgs !== undefined) scrubbedEvent.toolArgs = DLPService.scrubDeep(event.toolArgs);
    return scrubbedEvent;
}

/** Only assistant text and fixed activity labels may cross the live companion boundary. */
function companionOutput(live: LiveTurn, signal: AbortSignal): (event: TarsEvent) => void {
    live.update({ activity: live.attachments.length ? 'Reviewing attachments…' : 'Working…' });
    let pending = '';
    let preceding = '';
    let writing = false;
    return (event) => {
        if (signal.aborted) return;
        if (event.type === 'tool_call' || event.type === 'tool_response') {
            writing = false;
            pending = preceding = '';
            live.update({
                ...(event.type === 'tool_call' && { reset: true }),
                activity: event.type === 'tool_call' ? 'Using a tool…' : 'Reviewing results…'
            });
            return;
        }
        if (event.type === 'text' && event.role === 'assistant' && event.content) {
            if (!writing) live.update({ activity: 'Writing…' });
            writing = true;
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
        if (delta) live.update({ delta });
    };
}

function backgroundToolNames(options: BackgroundTaskOptions): string[] {
    const permitted = [
        ...BACKGROUND_TOOL_NAMES,
        ...(options.allowNotifications ? ['send_notification'] : []),
        ...(options.allowMemoryWrites ? ['memory'] : [])
    ];
    return options.allowedToolNames
        ? permitted.filter((name) => options.allowedToolNames?.includes(name))
        : permitted;
}

/**
 * Tars Supervisor - Core Orchestrator
 * Handles session management and Tars Engine execution.
 *
 * One run executes at a time because every run shares the engine and the
 * owner session. Waiting runs form a priority queue: owner turns (channels and
 * companion) always start before background work, FIFO within a priority.
 * Every run owns an AbortController linked to the caller's signal.
 */
export class Supervisor extends EventEmitter {
    private readonly config: Config;
    public readonly memory: MemoryManager;
    private processingSince: number | null = null;
    private active: ActiveRun | null = null;
    private readonly ownerQueue: QueuedRun[] = [];
    private readonly backgroundQueue: QueuedRun[] = [];

    constructor(
        private readonly tarsEngine: TarsEngine,
        private readonly sessionManager: SessionManager
    ) {
        super();
        this.config = Config.getInstance();
        this.memory = new MemoryManager(this.config);
    }

    /**
     * Executes an owner turn from a channel. While another run is active the
     * turn waits in the owner queue; it is refused with the busy message only
     * when that queue is full. Failures and cancellation arrive as an error
     * event.
     */
    public async run(
        content: string,
        onEvent: TarsOutputHandler,
        sessionId?: string,
        attachments?: AttachmentContext[],
        onStatus?: StatusUpdateHandler,
        options: SupervisorRunOptions = {}
    ): Promise<void> {
        if (this.ownerQueue.length >= OWNER_QUEUE_LIMIT) {
            throw new Error(SUPERVISOR_BUSY_MESSAGE);
        }
        try {
            await this.withRunSlot('owner', options.signal, false, async (run) => {
                if (options.isolated) {
                    const answer = await this.executePrivateTurn(
                        content,
                        run,
                        'This is a shared or relayed request. No owner context, tools or external effects are available.'
                    );
                    await onEvent({
                        type: 'text',
                        content: DLPService.scrub(answer),
                        role: 'assistant'
                    });
                    await onEvent({ type: 'done' });
                    return;
                }
                await this.executeOwnerTurn(content, onEvent, run, {
                    sessionId,
                    attachments,
                    onStatus
                });
            });
        } catch (error: unknown) {
            const errorMessage =
                error instanceof RunCancelledError
                    ? error.message
                    : DLPService.scrub(getErrorMessage(error));
            if (!(error instanceof RunCancelledError)) {
                logger.error(`❌ Supervisor execution error: ${errorMessage}`);
            }
            await onEvent({ type: 'error', error: errorMessage });
        }
    }

    /**
     * Owner turn for the companion gateway; resolves with the final reply.
     *
     * Normal turns share the owner chat session (history, compaction, memory)
     * and use the default tools unless `tools` supplies a companion-scoped set,
     * which then replaces them. Private turns are ephemeral and tool-free: no
     * history is read or written, nothing stored is recalled (no workspace
     * snapshot or skills), session usage is not recorded and `tools` is
     * ignored. `instruction` is an authorized, run-scoped system instruction
     * (e.g. memory or style the gateway selected) and is never persisted.
     *
     * Rejects with RunCancelledError when `signal` aborts while queued or
     * running, and with a scrubbed Error on failure.
     */
    public async runCompanion(
        text: string,
        signal: AbortSignal,
        isPrivate: boolean,
        instruction?: string,
        tools?: readonly AgentTool[],
        voiceSuggestion?: string,
        live?: LiveTurn,
        coreContext?: CoreContext
    ): Promise<string> {
        if (this.ownerQueue.length >= OWNER_QUEUE_LIMIT) {
            throw new Error(SUPERVISOR_BUSY_MESSAGE);
        }
        try {
            if (!isPrivate) live?.trace?.('waiting');
            const reply = await this.withRunSlot('owner', signal, false, (run) =>
                isPrivate
                    ? this.executePrivateTurn(text, run, instruction, voiceSuggestion, live)
                    : this.executeOwnerTurn(text, () => undefined, run, {
                          extraSystemInstruction: instruction,
                          voiceSuggestion,
                          coreContext,
                          live,
                          tools
                      })
            );
            return DLPService.scrub(reply);
        } catch (error: unknown) {
            if (error instanceof RunCancelledError) throw error;
            const errorMessage = DLPService.scrub(getErrorMessage(error));
            if (!isPrivate) logger.error(`❌ Companion turn failed: ${errorMessage}`);
            throw new Error(errorMessage);
        }
    }

    /**
     * Specialized execution for background tasks.
     * Runs with a stable cache-affinity ID without reading or persisting
     * conversation history, restricted to the background tool allowlist.
     * Waits behind owner turns; refused with ExecutionBusyError when the
     * background queue is full or the run cannot start in time.
     */
    public async executeTask(prompt: string, options: BackgroundTaskOptions = {}): Promise<string> {
        // Background work is silent unless explicitly allowed to notify (e.g. pulse
        // agent wakes). Cron and other callers keep the safe default of no
        // notifications. Memory writes stay off except for memory-purposed jobs
        // such as the nightly dream consolidation.
        const allowNotifications = options.allowNotifications ?? false;
        const allowMemoryWrites = options.allowMemoryWrites ?? false;
        logger.info(`⚙️ Executing background task...`);

        try {
            return await this.executeBackground(
                prompt,
                {
                    allowNotifications,
                    allowMemoryWrites,
                    allowedToolNames: backgroundToolNames(options)
                },
                {
                    signal: options.signal,
                    preemptible: options.preemptible ?? false,
                    timeoutMs: options.timeoutMs ?? BACKGROUND_DEADLINE_MS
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

    /**
     * Worker messages are evidence, not owner instructions. Plan-only, no tools.
     * An arriving owner turn preempts it; the preempted or unstartable event
     * rejects with ExecutionBusyError so the caller defers it.
     */
    public async executeWorkerEvent(prompt: string): Promise<string> {
        return this.executeBackground(
            prompt,
            { allowNotifications: false, allowMemoryWrites: false, allowedToolNames: [] },
            { preemptible: true, timeoutMs: WORKER_EVENT_DEADLINE_MS }
        );
    }

    private async executeOwnerTurn(
        content: string,
        onEvent: TarsOutputHandler,
        run: ActiveRun,
        turn: {
            sessionId?: string;
            attachments?: AttachmentContext[];
            onStatus?: StatusUpdateHandler;
            extraSystemInstruction?: string;
            voiceSuggestion?: string;
            live?: LiveTurn;
            coreContext?: CoreContext;
            tools?: readonly AgentTool[];
        }
    ): Promise<string> {
        logger.info(`🤖 Supervisor processing request (${content.length} characters)`);
        const signal = run.controller.signal;
        const started = performance.now();
        let firstTextMs: number | undefined;
        turn.live?.trace?.('acquired');
        const report = turn.live && companionOutput(turn.live, signal);
        if (turn.coreContext)
            turn.live?.update({
                activity:
                    turn.coreContext.mode === 'voice'
                        ? 'Voice handed to TARS Core…'
                        : 'TARS Core is working…'
            });

        // Track whether memory-mutating tools were used this turn
        let memoryMutated = false;

        // Get or create session asynchronously
        let sessionIdToUse: string | null = turn.sessionId || (await this.sessionManager.load());

        // Track user activity for idle suppression
        await this.sessionManager.touchActivity();

        // Proactive compression check before run starts
        if (sessionIdToUse) {
            await this.performCompressionIfNeeded(sessionIdToUse, false, signal);
            turn.live?.trace?.('context');
        }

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
                    content,
                    async (event) => {
                        // Learn session ID from Tars CLI if it was newly generated
                        if (event.sessionId && !sessionIdToUse) {
                            sessionIdToUse = event.sessionId;
                            await this.sessionManager.save(sessionIdToUse);
                        }

                        if (event.type === 'tool_call' || event.type === 'tool_response')
                            turn.live?.trace?.(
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
                            if (!turn.live) {
                                const argsPreview = JSON.stringify(
                                    DLPService.scrubDeep(event.toolArgs ?? {})
                                );
                                const truncatedArgs =
                                    argsPreview.length > 150
                                        ? argsPreview.substring(0, 150) + '...'
                                        : argsPreview;
                                logger.info(`   📥 Input: ${truncatedArgs}`);
                            }

                            // Detect memory-mutating MCP tool calls
                            const toolName = event.toolName;
                            if (
                                toolName.includes('memory_store_fact') ||
                                toolName.includes('memory_delete_fact') ||
                                (toolName.includes('manage_facts') &&
                                    (getStringProperty(event.toolArgs, 'action') === 'store' ||
                                        getStringProperty(event.toolArgs, 'action') === 'delete'))
                            ) {
                                logger.info(`   ✨ Memory Mutation: ${toolName}`);
                                memoryMutated = true;
                            }
                        }

                        // Log tool responses
                        if (!turn.live && event.type === 'tool_response' && event.toolName) {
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
                            turn.live?.trace?.('first_text');
                        }
                        if (
                            event.type === 'done' &&
                            event.usageStats &&
                            turn.coreContext &&
                            !signal.aborted
                        ) {
                            const { inputTokens, outputTokens, cachedTokens } = event.usageStats;
                            const metrics = {
                                mode: turn.coreContext.mode,
                                elapsedMs: Math.round(performance.now() - started),
                                firstTextMs,
                                inputTokens,
                                cachedTokens,
                                outputTokens,
                                toolCalls: toolCallCount
                            };
                            turn.live?.complete?.(metrics);
                            logger.info('[Core] ' + JSON.stringify(metrics));
                        }
                        if (report) report(event);
                        else await onEvent(scrubEvent(event));
                    },
                    sessionIdToUse || undefined,
                    turn.attachments,
                    turn.onStatus,
                    {
                        signal,
                        ...(turn.extraSystemInstruction !== undefined && {
                            extraSystemInstruction: turn.extraSystemInstruction
                        }),
                        ...(turn.coreContext && { coreContext: turn.coreContext }),
                        ...(turn.voiceSuggestion && { voiceSuggestion: turn.voiceSuggestion }),
                        ...(turn.live?.attachments.length && {
                            companionAttachments: turn.live.attachments
                        }),
                        ...(turn.tools !== undefined && { tools: turn.tools })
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
                    turn.live?.trace?.('retry');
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

        // If a memory-mutating tool was used, refresh system instruction in-place
        // instead of destroying the session
        if (memoryMutated) {
            logger.info('[Supervisor] Memory mutated — refreshing system instruction in-place');
            this.tarsEngine.refreshSystemInstruction();
        }
        return reply;
    }

    /** Ephemeral, tool-free, recall-free turn: nothing is read from or written to storage. */
    private executePrivateTurn(
        text: string,
        run: ActiveRun,
        instruction: string | undefined,
        voiceSuggestion?: string,
        live?: LiveTurn
    ): Promise<string> {
        const signal = run.controller.signal;
        const report = live ? companionOutput(live, signal) : () => undefined;
        return this.tarsEngine.run(text, report, randomUUID(), undefined, undefined, {
            ephemeral: true,
            allowedToolNames: [],
            allowNotifications: false,
            allowMemoryWrites: false,
            recallWorkspace: false,
            modelRole: 'chat',
            signal,
            ...(voiceSuggestion && { voiceSuggestion }),
            ...(live?.attachments.length && { companionAttachments: live.attachments }),
            ...(instruction !== undefined && { extraSystemInstruction: instruction })
        });
    }

    private executeBackground(
        prompt: string,
        engineOptions: {
            allowNotifications: boolean;
            allowMemoryWrites: boolean;
            allowedToolNames: readonly string[];
        },
        runOptions: { signal?: AbortSignal; preemptible: boolean; timeoutMs: number }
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
                            if (event.type === 'tool_call') run.effectStarted = true;
                        },
                        BACKGROUND_SESSION_ID,
                        undefined,
                        undefined,
                        {
                            ...engineOptions,
                            ephemeral: true,
                            modelRole: 'background',
                            recallWorkspace: false,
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
        work: (run: ActiveRun) => Promise<T>
    ): Promise<T> {
        if (signal?.aborted) throw new RunCancelledError();
        const run: ActiveRun = {
            priority,
            controller: new AbortController(),
            preemptible,
            effectStarted: false,
            preempted: false
        };
        // Queues are only non-empty while a run is active, so an idle slot is free.
        if (this.active === null) this.activate(run);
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
        if (isOwner) this.preemptBackground();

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

    /** An owner turn reclaims the slot from background work that has not started a tool. */
    private preemptBackground(): void {
        const active = this.active;
        if (
            !active ||
            active.priority !== 'background' ||
            !active.preemptible ||
            active.effectStarted ||
            active.preempted
        ) {
            return;
        }
        active.preempted = true;
        logger.info('⏸️ Owner turn waiting; preempting background run before any tool started');
        active.controller.abort(new ExecutionBusyError());
    }

    private activate(run: ActiveRun): void {
        this.active = run;
        this.processingSince = Date.now();
    }

    private finishRun(run: ActiveRun): void {
        if (this.active !== run) return;
        this.active = null;
        this.processingSince = null;
        const next = this.ownerQueue.shift() ?? this.backgroundQueue.shift();
        if (next) next.start();
        else this.emit('idle');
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

    /** True while a run is active; queued runs exist only behind an active one. */
    public isBusy(): boolean {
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

import { hmacHex } from './gateway-secrets.js';
import type { GatewayStore, TurnState } from './gateway-store.js';
import { GatewayError, type GatewayRun, type VoiceHandoff } from './gateway-types.js';

export const TURN_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export const MAX_TURN_TEXT_CHARS = 32_000;
export const MAX_QUEUED_TURNS = 20;
export const DEFAULT_TURN_TIMEOUT_MS = 15 * 60 * 1000;
export const PRIVATE_RETENTION_MS = 30 * 60 * 1000;
const CANCEL_SETTLE_MS = 2000;
const STOP_SETTLE_MS = 5000;

export const FAILED_NOTICE = 'The assistant could not complete this turn.';
export const TIMEOUT_NOTICE = 'The turn timed out and was stopped.';
export const INTERRUPTED_NOTICE = 'Interrupted by a host restart. It was not retried.';
export const SHUTDOWN_NOTICE = 'Interrupted by a host shutdown. It was not retried.';

type AbortCause = 'cancel' | 'revoked' | 'timeout' | 'shutdown';

interface LiveTurn {
    id: string;
    deviceId: string;
    isPrivate: boolean;
    text: string;
    voice?: VoiceHandoff;
    state: TurnState;
    /** Reply or notice once terminal. Only private replies depend on this copy. */
    result: string;
    controller?: AbortController;
    cause?: AbortCause;
    committed?: boolean;
    settled?: Promise<void>;
    purgeTimer?: NodeJS.Timeout;
}

export interface TurnView {
    id: string;
    state: TurnState;
    text: string;
}
export interface TurnSubmission {
    id: string;
    text: string;
    private?: boolean;
    voice?: VoiceHandoff;
}
export interface GatewayTurnsOptions {
    timeoutMs?: number;
    privateRetentionMs?: number;
    onCommitted?: (id: string, text: string, reply: string) => void;
    /** Receives run failures. For private turns, do not record anything derived from the text. */
    onError?: (turnId: string, error: unknown, isPrivate: boolean) => void;
}

function isTerminal(state: TurnState): boolean {
    return state === 'done' || state === 'failed' || state === 'cancelled';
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
 * One-writer turn sequencer. Turns run strictly one at a time through the injected `run`
 * callback. Shared turns are durable and appear in history; private turns keep their text and
 * reply only in memory, are visible only to the device that sent them and expire after a
 * retention window. Nothing admitted by an earlier process is ever re-run.
 */
export class GatewayTurns {
    private readonly live = new Map<string, LiveTurn>();
    private readonly queue: string[] = [];
    private readonly timeoutMs: number;
    private readonly privateRetentionMs: number;
    private readonly macKey: string;
    private active: LiveTurn | null = null;
    private stopped = false;
    constructor(
        private readonly store: GatewayStore,
        private readonly run: GatewayRun,
        private readonly options: GatewayTurnsOptions = {}
    ) {
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
        this.privateRetentionMs = options.privateRetentionMs ?? PRIVATE_RETENTION_MS;
        this.macKey = store.macKey();
        store.failInterruptedTurns(INTERRUPTED_NOTICE);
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
        const isPrivate = input.private === true;
        const requestMac = hmacHex(
            this.macKey,
            JSON.stringify([
                deviceId,
                isPrivate,
                isPrivate ? input.id : text,
                ...(!isPrivate && input.voice ? [input.voice.instructions] : [])
            ])
        );
        const existing = this.store.findTurn(input.id);
        if (existing) {
            if (existing.requestMac !== requestMac)
                throw new GatewayError(409, 'Turn id was already used for a different request');
            return { view: this.view(deviceId, input.id), created: false };
        }
        if (this.queue.length >= MAX_QUEUED_TURNS)
            throw new GatewayError(429, 'Too many turns are waiting');
        this.store.admitTurn({ id: input.id, deviceId, isPrivate, requestMac, text });
        this.live.set(input.id, {
            id: input.id,
            deviceId,
            isPrivate,
            text,
            voice: input.voice,
            state: 'queued',
            result: ''
        });
        this.queue.push(input.id);
        queueMicrotask(() => this.pump());
        return { view: { id: input.id, state: 'queued', text: '' }, created: true };
    }

    /** Current state as seen by `deviceId`. Private turns of other devices do not exist for it. */
    view(deviceId: string, id: string): TurnView {
        const live = this.live.get(id);
        if (live) {
            if (live.isPrivate && live.deviceId !== deviceId)
                throw new GatewayError(404, 'Turn not found');
            return { id, state: live.state, text: isTerminal(live.state) ? live.result : '' };
        }
        const stored = this.store.findTurn(id);
        if (!stored || (stored.isPrivate && stored.deviceId !== deviceId))
            throw new GatewayError(404, 'Turn not found');
        if (stored.isPrivate) throw new GatewayError(410, 'Private turn is no longer available');
        return { id, state: stored.state, text: stored.result ?? '' };
    }

    /**
     * Cancels a queued turn immediately, or aborts a running one and waits briefly for it to
     * settle. Returns the real state, which stays `running` if the run has not yet stopped.
     */
    async cancel(deviceId: string, id: string): Promise<TurnView> {
        const current = this.view(deviceId, id);
        const live = this.live.get(id);
        if (!live || isTerminal(current.state)) return current;
        this.abort(live, 'cancel');
        await settleWithin(live.settled, CANCEL_SETTLE_MS);
        return this.view(deviceId, id);
    }

    /** Revocation fence: stops the device's queued and running work and drops private replies. */
    fenceDevice(deviceId: string): void {
        for (const live of [...this.live.values()]) {
            if (live.deviceId !== deviceId) continue;
            if (isTerminal(live.state)) {
                if (live.isPrivate) this.forget(live);
                continue;
            }
            this.abort(live, 'revoked');
        }
    }

    /** Stops accepting turns, fails queued ones and aborts the running one. */
    async stop(): Promise<void> {
        this.stopped = true;
        for (const id of this.queue.splice(0)) {
            const live = this.live.get(id);
            if (live) this.finish(live, 'failed', SHUTDOWN_NOTICE);
        }
        const active = this.active;
        if (active) {
            this.abort(active, 'shutdown');
            await settleWithin(active.settled, STOP_SETTLE_MS);
        }
        for (const live of this.live.values()) clearTimeout(live.purgeTimer);
        this.live.clear();
    }

    private abort(live: LiveTurn, cause: AbortCause): void {
        if (live.state === 'queued') {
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

    private pump(): void {
        if (this.active || this.stopped) return;
        const id = this.queue.shift();
        if (!id) return;
        const live = this.live.get(id);
        if (!live) return this.pump();
        this.active = live;
        live.settled = this.execute(live).finally(() => {
            this.active = null;
            this.pump();
        });
    }

    private async execute(live: LiveTurn): Promise<void> {
        if (!this.store.updateTurn(live.id, 'running', null)) {
            this.forget(live);
            return;
        }
        live.state = 'running';
        const controller = new AbortController();
        live.controller = controller;
        const timer = setTimeout(() => this.abort(live, 'timeout'), this.timeoutMs);
        timer.unref?.();
        try {
            const reply = await Promise.resolve().then(() =>
                live.isPrivate
                    ? live.voice
                        ? this.run(live.text, controller.signal, true, undefined, live.voice)
                        : this.run(live.text, controller.signal, true)
                    : this.run(
                          live.text,
                          controller.signal,
                          false,
                          {
                              turnId: live.id,
                              committed: () => {
                                  live.committed = true;
                              }
                          },
                          live.voice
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
                this.options.onError?.(live.id, error, live.isPrivate);
                this.finish(live, 'failed', FAILED_NOTICE);
            }
        } finally {
            clearTimeout(timer);
        }
    }

    private finishAborted(live: LiveTurn): void {
        if (live.cause === 'timeout') this.finish(live, 'failed', TIMEOUT_NOTICE);
        else if (live.cause === 'shutdown') this.finish(live, 'failed', SHUTDOWN_NOTICE);
        else this.finish(live, 'cancelled', '');
    }

    private finish(live: LiveTurn, state: Exclude<TurnState, 'queued' | 'running'>, text: string) {
        try {
            this.store.updateTurn(live.id, state, text);
            if (state === 'done' && !live.isPrivate)
                this.options.onCommitted?.(live.id, live.text, text);
        } catch (error) {
            // The store is closing; recovery on the next start marks the turn failed.
            this.options.onError?.(live.id, error, live.isPrivate);
        }
        live.state = state;
        live.result = text;
        live.text = '';
        if (!live.isPrivate || live.cause === 'revoked' || this.stopped) {
            this.forget(live);
            return;
        }
        live.purgeTimer = setTimeout(() => this.forget(live), this.privateRetentionMs);
        live.purgeTimer.unref?.();
    }

    private forget(live: LiveTurn): void {
        clearTimeout(live.purgeTimer);
        live.result = '';
        this.live.delete(live.id);
    }
}

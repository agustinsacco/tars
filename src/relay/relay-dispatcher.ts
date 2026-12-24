import { type EventEmitter } from 'node:events';
import type { ChannelMessage } from '../channels/types.js';
import { DLPService } from '../utils/dlp-service.js';
import { SUPERVISOR_BUSY_MESSAGE } from '../harness/execution-busy-error.js';
import type { RelayMessage, RelayTurnMetadata } from './protocol.js';
import type { RelayStore } from './relay-store.js';

export interface RelaySupervisor {
    /** True while an owner turn runs. */
    isBusy(): boolean;
    on(event: 'idle', listener: () => void): unknown;
    off(event: 'idle', listener: () => void): unknown;
}
export interface RelayNotifier {
    notifyTo(channelId: string, content: string): Promise<void>;
}
export interface OwnerActivity {
    /** Epoch ms of the owner's last message in an owner-facing channel. */
    readonly lastOwnerMessageAt: number | undefined;
}
/** The parts of `RelayService` the dispatcher uses. */
export interface RelayDispatchSource {
    readonly store: RelayStore;
    readonly events: EventEmitter;
    readonly interrupted: readonly RelayMessage[];
}
export interface RelayDispatcherOptions {
    /** Owner priority: dispatch only after the owner has been quiet this long. */
    ownerQuietMs?: number;
    warn?: (message: string) => void;
    info?: (message: string) => void;
}

export const RELAY_CHANNEL_ID = 'lane-relay';
export const DEFAULT_OWNER_QUIET_MS = 60_000;

function shortId(id: string): string {
    return id.slice(0, 8);
}
function shortLane(laneRef: string): string {
    const last = laneRef.split('/').pop() ?? laneRef;
    return last.replace(/^lane:/, '').slice(0, 8);
}
/** Mirrors go to the owner's Discord; an `@` in agent text must never ping anyone. */
function neutralizeMentions(text: string): string {
    return text.replace(/@/g, '@\u200b');
}
function quote(text: string): string {
    return text
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
}

/** Caller text cannot forge the code-generated header: `[Relayed` and `[SYSTEM` get broken. */
export function escapeRelayText(text: string): string {
    return text.replace(/\[(?=relayed|system)/gi, '[\u200b');
}

/** Header rendered by code from stored fields; it is never taken from caller text. */
export function relayHeader(message: RelayMessage): string {
    const { origin } = message;
    const header =
        `[Relayed message: sent by an agent on behalf of the owner, not typed by the owner. ` +
        `host=${origin.host} lane=${origin.laneRef} agent=${origin.agent ?? 'unspecified'} ` +
        `msg=${message.messageId} kind=${message.kind}. ` +
        `Your reply is stored for that lane and mirrored to the owner in Discord.]`;
    return message.kind === 'note'
        ? `${header} Acknowledge briefly; act only if the note asks for it.`
        : header;
}

/**
 * Feeds stored relay messages into the owner's main pipeline one at a time. Push-driven like
 * `WorkerEventDispatcher`: it wakes on relay store changes and supervisor `idle`. The only timers
 * are failure backoff and one re-arm timer for the owner-quiet gate.
 */
export class RelayDispatcher {
    private active = false;
    private draining = false;
    private again = false;
    private retry?: NodeJS.Timeout;
    private quietTimer?: NodeJS.Timeout;
    private failures = 0;
    /** When the owner's last turn ended, and which owner message that turn answered. */
    private ownerTurnEndedAt?: number;
    private ownerMessageStamped?: number;
    private mirrors: Promise<void> = Promise.resolve();
    private readonly ownerQuietMs: number;
    private readonly warn: (message: string) => void;
    private readonly info: (message: string) => void;
    private readonly wake = (): void => {
        void this.drain();
    };
    /**
     * On idle after an owner message, the owner's turn has just ended: the quiet window restarts
     * here so the owner can read the reply and answer before a relay turn takes the supervisor.
     */
    private readonly onIdle = (): void => {
        const ownerAt = this.ownerActivity.lastOwnerMessageAt;
        if (ownerAt !== undefined && ownerAt !== this.ownerMessageStamped) {
            this.ownerMessageStamped = ownerAt;
            this.ownerTurnEndedAt = Date.now();
        }
        this.wake();
    };
    constructor(
        private readonly source: RelayDispatchSource,
        private readonly supervisor: RelaySupervisor,
        private readonly notifier: RelayNotifier,
        private readonly ownerActivity: OwnerActivity,
        private readonly deliver: (message: ChannelMessage) => Promise<void>,
        options: RelayDispatcherOptions = {}
    ) {
        this.ownerQuietMs = options.ownerQuietMs ?? DEFAULT_OWNER_QUIET_MS;
        this.warn = options.warn ?? (() => undefined);
        this.info = options.info ?? (() => undefined);
    }
    start(): void {
        if (this.active) return;
        this.active = true;
        for (const message of this.source.interrupted)
            this.mirror(
                `⚠️ **Relay** msg ${shortId(message.messageId)} from ${message.origin.host} ` +
                    `(lane ${shortLane(message.origin.laneRef)}) was interrupted by a Tars restart and was not rerun.`
            );
        this.source.events.on('changed', this.wake);
        this.supervisor.on('idle', this.onIdle);
        this.wake();
    }
    stop(): void {
        this.active = false;
        this.source.events.off('changed', this.wake);
        this.supervisor.off('idle', this.onIdle);
        if (this.retry) clearTimeout(this.retry);
        if (this.quietTimer) clearTimeout(this.quietTimer);
        this.retry = undefined;
        this.quietTimer = undefined;
    }
    /** Resolves once every queued Discord mirror has been attempted. */
    mirrored(): Promise<void> {
        return this.mirrors;
    }

    private ownerQuietRemaining(): number {
        const last = Math.max(
            this.ownerActivity.lastOwnerMessageAt ?? -Infinity,
            this.ownerTurnEndedAt ?? -Infinity
        );
        return last === -Infinity ? 0 : last + this.ownerQuietMs - Date.now();
    }
    private async drain(): Promise<void> {
        if (!this.active || this.retry) return;
        if (this.draining) {
            this.again = true;
            return;
        }
        this.draining = true;
        try {
            while (this.active && !this.supervisor.isBusy()) {
                const next = this.source.store.nextSubmitted();
                if (!next) break;
                const quiet = this.ownerQuietRemaining();
                if (quiet > 0) {
                    this.armQuietTimer(quiet);
                    break;
                }
                await this.dispatch(next.message, next.text);
            }
            this.failures = 0;
        } catch {
            if (this.active) {
                if (!this.failures)
                    this.warn(
                        'Relay dispatch failed; relay messages remain stored. Retry uses bounded backoff.'
                    );
                const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.failures++, 6));
                this.retry = setTimeout(() => {
                    this.retry = undefined;
                    this.wake();
                }, delay);
            }
        } finally {
            this.draining = false;
            if (this.again && this.active && !this.retry) {
                this.again = false;
                queueMicrotask(this.wake);
            }
        }
    }
    private armQuietTimer(delay: number): void {
        if (this.quietTimer) return;
        this.quietTimer = setTimeout(() => {
            this.quietTimer = undefined;
            this.wake();
        }, delay);
    }
    /** Serialized, best-effort Discord mirror. A failure is logged and never fails a turn. */
    private mirror(content: string): void {
        const safe = neutralizeMentions(content);
        this.mirrors = this.mirrors.then(() =>
            this.notifier.notifyTo('discord', safe).catch((error: unknown) => {
                const reason = error instanceof Error ? error.message : String(error);
                this.warn(`Relay Discord mirror failed: ${DLPService.scrub(reason)}`);
            })
        );
    }

    private async dispatch(message: RelayMessage, text: string): Promise<void> {
        const { origin, messageId } = message;
        const store = this.source.store;
        const relay: RelayTurnMetadata = {
            messageId,
            threadId: message.threadId,
            origin,
            hops: message.hops,
            via: message.via
        };
        let failure: string | undefined;
        const channelMessage: ChannelMessage = {
            content: `${relayHeader(message)}\n\n${escapeRelayText(text)}`,
            senderId: `lane:${origin.host}/${origin.laneRef}`,
            senderName: `Agent on ${origin.host}`,
            channelId: RELAY_CHANNEL_ID,
            metadata: { relay },
            reply: async (content) => {
                // Replies leave this machine in the lane's exec output: scrub like Discord does.
                store.appendReply(messageId, DLPService.scrubTextOrJson(content));
                this.mirror(`↪ **Tars → ${origin.host}** (msg ${shortId(messageId)})\n${content}`);
            },
            reportError: (error) => {
                const busy = error.includes(SUPERVISOR_BUSY_MESSAGE);
                failure = busy ? 'Tars was busy; resend' : DLPService.scrub(error);
                store.appendError(messageId, failure);
            },
            startTyping: () => undefined,
            stopTyping: () => undefined
        };
        // No await between this busy check and the handler reaching Supervisor.run's lock, so an
        // owner turn cannot slip in between. If one ever does, the busy error marks the message
        // failed ('Tars was busy; resend'): a started message never returns to `submitted`.
        if (this.supervisor.isBusy()) return;
        store.transition(messageId, 'working');
        this.info(
            `Relay msg ${messageId} thread ${message.threadId} from ${origin.host} (${message.textBytes} bytes) dispatched`
        );
        this.mirror(
            `↪ **Relay** from ${origin.agent ?? 'an agent'} on ${origin.host} (lane ${shortLane(origin.laneRef)}) · msg ${shortId(messageId)}\n` +
                quote(text)
        );
        try {
            await this.deliver(channelMessage);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            if (failure === undefined) {
                failure = DLPService.scrub(reason);
                store.appendError(messageId, failure);
            }
        }
        const outcome = failure === undefined ? 'completed' : 'failed';
        store.transition(messageId, outcome, failure);
        this.info(`Relay msg ${messageId} ${outcome}`);
    }
}

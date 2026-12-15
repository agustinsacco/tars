import path from 'node:path';
import { EventEmitter } from 'node:events';
import { RelayServer, type RelayHandlers } from './relay-server.js';
import { RelayStore, fitContext } from './relay-store.js';
import {
    RELAY_PROTOCOL_VERSION,
    RelayError,
    RelayLimits,
    type RelayMessage,
    type RelayOperation
} from './protocol.js';

/** Read-only view of the owner's main conversation, provided by a later stage. */
export interface ConversationReader {
    /** Turns newest first, at most `maxBytes` serialized, with the cursor for the next page. */
    page(
        before: number | undefined,
        limit: number,
        tools: boolean,
        maxBytes: number
    ): unknown | Promise<unknown>;
    /** Last `n` user/assistant text turns, oldest first, each cut to `maxChars`. */
    tail(n: number, maxChars: number): unknown[] | Promise<unknown[]>;
}
export interface RelayServiceOptions {
    tarsVersion: string;
    isBusy?: () => boolean;
    conversation?: ConversationReader;
    warn?: (message: string) => void;
    /** Clock for the store; injectable in tests. */
    now?: () => number;
}
type RelayExecuteOperation = Exclude<RelayOperation, { op: 'hello' }>;

const CONVERSATION_TURNS = 4;
const CONVERSATION_TURN_CHARS = 400;
/** Bytes a field added by the service may take, so the whole response still fits `maxBytes`. */
const TIMED_OUT_FIELD_BYTES = Buffer.byteLength(',"timedOut":false');
const BUSY_FIELD_BYTES = Buffer.byteLength(',"busy":false');

/**
 * Owns the relay store and socket for one Tars home. Emits `changed` after every store write so
 * the dispatcher can drain without polling.
 */
export class RelayService {
    readonly events = new EventEmitter();
    readonly socketPath: string;
    readonly databasePath: string;
    private relayStore?: RelayStore;
    private server?: RelayServer;
    private unsubscribe?: () => void;
    private readonly waiters = new Set<() => void>();
    private readonly warn: (message: string) => void;
    private recovered: RelayMessage[] = [];
    constructor(
        home: string,
        private readonly options: RelayServiceOptions
    ) {
        this.socketPath = path.join(home, 'run', 'relay', 'relay.sock');
        this.databasePath = path.join(home, 'data', 'relay', 'state.sqlite');
        this.warn = options.warn ?? (() => undefined);
    }
    /** Messages marked `interrupted` by the last start, so they can be reported once. */
    get interrupted(): readonly RelayMessage[] {
        return this.recovered;
    }
    get store(): RelayStore {
        if (!this.relayStore) throw new Error('Relay service is not started');
        return this.relayStore;
    }
    async start(): Promise<void> {
        if (this.relayStore) return;
        const store = new RelayStore(this.databasePath, { now: this.options.now });
        this.relayStore = store;
        this.unsubscribe = store.onChange(() => {
            for (const waiter of [...this.waiters]) waiter();
            this.events.emit('changed');
        });
        const handlers: RelayHandlers = {
            hello: () => this.audited({ op: 'hello' }, () => this.hello()),
            execute: (operation, signal) =>
                this.audited(operation, () => this.execute(operation, signal))
        };
        this.server = new RelayServer(this.socketPath, handlers, this.warn);
        try {
            // Recover only after the socket proves no other live relay owns this home.
            await this.server.start();
            this.recovered = store.recoverInterrupted();
            if (this.recovered.length)
                this.warn(
                    `Relay: ${this.recovered.length} message(s) were mid-turn at shutdown and are marked interrupted; none were rerun.`
                );
        } catch (error) {
            await this.stop();
            throw error;
        }
    }
    async stop(): Promise<void> {
        const server = this.server,
            store = this.relayStore;
        this.server = undefined;
        this.relayStore = undefined;
        await server?.stop();
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        this.waiters.clear();
        store?.close();
    }

    private hello() {
        return {
            protocol: RELAY_PROTOCOL_VERSION,
            tarsVersion: this.options.tarsVersion,
            enabled: true,
            busy: this.busy(),
            queueDepth: this.store.queueDepth()
        };
    }
    private busy(): boolean {
        return this.options.isBusy?.() ?? false;
    }
    /** One audit row per operation: ids, result code and byte counts, never message text. */
    private audited<T>(operation: RelayOperation, run: () => T): T {
        const fields = {
            host: operation.op === 'send' ? operation.origin.host : undefined,
            laneRef:
                operation.op === 'send'
                    ? operation.origin.laneRef
                    : 'laneRef' in operation
                      ? operation.laneRef
                      : undefined,
            messageId: 'messageId' in operation ? operation.messageId : undefined
        };
        const record = (result: string, data?: unknown) => {
            try {
                this.relayStore?.audit(operation.op, {
                    ...fields,
                    result,
                    bytes:
                        operation.op === 'send'
                            ? Buffer.byteLength(operation.text, 'utf8')
                            : data === undefined
                              ? 0
                              : Buffer.byteLength(JSON.stringify(data) ?? '', 'utf8')
                });
            } catch {
                this.warn(`Relay audit write failed for ${operation.op}`);
            }
        };
        const failed = (error: unknown) =>
            record(error instanceof RelayError ? error.code : 'internal');
        let result: T;
        try {
            result = run();
        } catch (error) {
            failed(error);
            throw error;
        }
        if (result instanceof Promise)
            return result.then(
                (data: unknown) => {
                    record('ok', data);
                    return data;
                },
                (error: unknown) => {
                    failed(error);
                    throw error;
                }
            ) as T;
        record('ok', result);
        return result;
    }
    private async execute(operation: RelayExecuteOperation, signal: AbortSignal): Promise<unknown> {
        const store = this.store;
        switch (operation.op) {
            case 'send':
                return store.send(operation);
            case 'status':
                return {
                    ...store.status({
                        ...operation,
                        maxBytes: operation.maxBytes - BUSY_FIELD_BYTES
                    }),
                    busy: this.busy()
                };
            case 'replies':
                return store.replies(
                    operation.threadId,
                    operation.since,
                    operation.limit,
                    operation.maxBytes
                );
            case 'wait':
                return this.wait(operation, signal);
            case 'context':
                return this.context(operation);
            case 'history': {
                const reader = this.options.conversation;
                if (!reader)
                    throw new RelayError('unavailable', 'Conversation history is not available');
                return reader.page(
                    operation.before,
                    operation.limit,
                    operation.tools,
                    operation.maxBytes
                );
            }
            case 'cancel': {
                const message = store.cancel(operation.messageId);
                return {
                    messageId: message.messageId,
                    threadId: message.threadId,
                    state: message.state
                };
            }
        }
    }
    /** Parks on store changes (no polling) until items exist past `since` or the timeout ends. */
    private async wait(
        operation: Extract<RelayOperation, { op: 'wait' }>,
        signal: AbortSignal
    ): Promise<unknown> {
        const maxBytes = operation.maxBytes - TIMED_OUT_FIELD_BYTES;
        const read = () =>
            this.store.replies(
                operation.threadId,
                operation.since,
                RelayLimits.pageItems,
                maxBytes
            );
        const first = read();
        if (first.items.length || operation.timeoutMs === 0)
            return { ...first, timedOut: !first.items.length };
        await new Promise<void>((resolve, reject) => {
            const finish = () => {
                clearTimeout(timer);
                this.waiters.delete(check);
                signal.removeEventListener('abort', aborted);
            };
            const check = () => {
                try {
                    if (!read().items.length) return;
                } catch (error) {
                    finish();
                    reject(error instanceof Error ? error : new Error(String(error)));
                    return;
                }
                finish();
                resolve();
            };
            const aborted = () => {
                finish();
                reject(
                    new RelayError('unavailable', 'Relay wait ended: caller left or relay stopped')
                );
            };
            const timer = setTimeout(() => {
                finish();
                resolve();
            }, operation.timeoutMs);
            if (signal.aborted) {
                aborted();
                return;
            }
            signal.addEventListener('abort', aborted, { once: true });
            this.waiters.add(check);
        });
        const page = read();
        return { ...page, timedOut: !page.items.length };
    }
    private async context(operation: Extract<RelayOperation, { op: 'context' }>): Promise<unknown> {
        const relay = this.store.context({
            threadId: operation.threadId,
            laneRef: operation.laneRef,
            host: operation.host,
            maxBytes: RelayLimits.frameBytes
        });
        const reader = this.options.conversation;
        const conversationTail = reader
            ? await reader.tail(CONVERSATION_TURNS, CONVERSATION_TURN_CHARS)
            : undefined;
        return fitContext(
            {
                tars: {
                    version: this.options.tarsVersion,
                    online: true,
                    busy: this.busy(),
                    queueDepth: this.store.queueDepth()
                },
                thread: relay.thread,
                lastReplies: relay.lastReplies,
                recentThreads: relay.recentThreads,
                ...(conversationTail ? { conversationTail } : {}),
                truncated: relay.truncated
            },
            operation.maxBytes
        );
    }
}

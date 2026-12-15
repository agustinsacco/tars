import type { ChannelMessage, CommunicationChannel } from '../channels/types.js';
import type { SessionManager } from '../supervisor/session-manager.js';
import { DLPService } from '../utils/dlp-service.js';
import { SessionConversationReader } from './conversation-reader.js';
import {
    RELAY_CHANNEL_ID,
    RelayDispatcher,
    type OwnerActivity,
    type RelayNotifier,
    type RelaySupervisor
} from './relay-dispatcher.js';
import { RelayService, type ConversationReader } from './relay-service.js';
import { loadLaneRelaySettings, type LaneRelaySettings } from './relay-settings.js';

export { loadLaneRelaySettings, type LaneRelaySettings };

export interface RelayChannelOptions {
    home: string;
    settings: LaneRelaySettings;
    supervisor: RelaySupervisor;
    notifier: RelayNotifier;
    ownerActivity: OwnerActivity;
    conversation?: ConversationReader;
    tarsVersion: string;
    warn?: (message: string) => void;
    info?: (message: string) => void;
}

/**
 * Inbound channel for lanes on paired hosts (`tars relay` over an owner-only socket). It is never
 * a notification target and never counts as owner activity; replies are stored for the lane and
 * mirrored to Discord by the dispatcher.
 */
export class RelayChannel implements CommunicationChannel {
    readonly id = RELAY_CHANNEL_ID;
    readonly tracksActivity = false;
    private handler?: (message: ChannelMessage) => Promise<void>;
    private service?: RelayService;
    private dispatcher?: RelayDispatcher;
    private readonly warn: (message: string) => void;
    constructor(private readonly options: RelayChannelOptions) {
        this.warn = options.warn ?? (() => undefined);
    }
    get isEnabled(): boolean {
        return this.options.settings.enabled;
    }
    get socketPath(): string | undefined {
        return this.service?.socketPath;
    }
    /** Never throws: a relay that cannot start must not take Discord down with it. */
    async start(): Promise<void> {
        if (!this.isEnabled || this.service) return;
        const { options } = this;
        const service = new RelayService(options.home, {
            tarsVersion: options.tarsVersion,
            isBusy: () => options.supervisor.isBusy(),
            conversation: options.conversation,
            warn: this.warn
        });
        try {
            await service.start();
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            this.warn(
                `Lane relay unavailable; other channels continue: ${DLPService.scrub(reason)}`
            );
            return;
        }
        this.service = service;
        this.dispatcher = new RelayDispatcher(
            service,
            options.supervisor,
            options.notifier,
            options.ownerActivity,
            (message) => this.deliver(message),
            {
                ownerQuietMs: options.settings.ownerQuietMs,
                warn: this.warn,
                info: options.info
            }
        );
        this.dispatcher.start();
    }
    async stop(): Promise<void> {
        this.dispatcher?.stop();
        this.dispatcher = undefined;
        const service = this.service;
        this.service = undefined;
        await service?.stop();
    }
    onMessage(handler: (message: ChannelMessage) => Promise<void>): void {
        this.handler = handler;
    }
    /** Resolves once queued Discord mirrors have been attempted. */
    mirrored(): Promise<void> {
        return this.dispatcher?.mirrored() ?? Promise.resolve();
    }
    async notify(): Promise<void> {}
    async sendStatus(): Promise<void> {}
    async editStatus(): Promise<boolean> {
        return false;
    }
    clearStatus(): void {}

    private async deliver(message: ChannelMessage): Promise<void> {
        if (!this.handler) throw new Error('Lane relay has no message handler');
        await this.handler(message);
    }
}

export interface LaneRelayDependencies {
    home: string;
    configFilePath: string;
    sessionFilePath: string;
    sessionManager: Pick<SessionManager, 'getStats'>;
    supervisor: RelaySupervisor;
    channelManager: RelayNotifier & OwnerActivity & { hasChannel(id: string): boolean };
    tarsVersion: string;
    warn?: (message: string) => void;
    info?: (message: string) => void;
}

/** Builds the relay channel from config.json, or returns undefined when it is disabled. */
export function createLaneRelayChannel(deps: LaneRelayDependencies): RelayChannel | undefined {
    const settings = loadLaneRelaySettings(deps.configFilePath, deps.warn);
    if (!settings.enabled) return undefined;
    // Discord mirroring is what lets the owner see relay turns. Without it, the default-on relay
    // stays off; an owner who sets `enabled: true` explicitly accepts running without mirrors.
    if (!settings.explicit && !deps.channelManager.hasChannel('discord')) {
        deps.warn?.(
            'Lane relay not started: no Discord channel to mirror relay turns. Set channels.laneRelay.enabled to true to run it anyway.'
        );
        return undefined;
    }
    return new RelayChannel({
        home: deps.home,
        settings,
        supervisor: deps.supervisor,
        notifier: deps.channelManager,
        ownerActivity: deps.channelManager,
        conversation: new SessionConversationReader({
            homeDir: deps.home,
            sessionFilePath: deps.sessionFilePath,
            sessionManager: deps.sessionManager,
            exposeConversation: settings.exposeConversation
        }),
        tarsVersion: deps.tarsVersion,
        warn: deps.warn,
        info: deps.info
    });
}

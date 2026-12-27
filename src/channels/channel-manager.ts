import type { CommunicationChannel, ChannelMessage } from './types.js';
import { DiscordChannel } from './discord/discord-channel.js';
import { VoiceRelayChannel } from './voice-relay/voice-relay-channel.js';
import logger from '../utils/logger.js';
import { Config } from '../config/config.js';
import { listener } from '../companion/preferences.js';
import { DLPService } from '../utils/dlp-service.js';

export interface ChannelManagerOptions {
    readonly skipDiscord?: boolean;
}

/**
 * Orchestrates all communication channels (Discord, etc.)
 */
export class ChannelManager {
    private readonly channels: Map<string, CommunicationChannel> = new Map();
    private readonly config: Config;
    private messageHandler?: (message: ChannelMessage) => Promise<void>;
    private lastActiveChannelId?: string;
    private ownerMessageAt?: number;

    constructor(options: ChannelManagerOptions = {}) {
        this.config = Config.getInstance();
        if (!options.skipDiscord) {
            this.initializeChannels();
        }
    }

    /**
     * Initialize enabled channels based on configuration
     */
    private initializeChannels(): void {
        // 1. Initialize Discord
        const discord = new DiscordChannel();
        if (discord.isEnabled) {
            this.channels.set(discord.id, discord);
        }
        // The relay is loopback-only and remains disabled until explicitly configured.
        const voiceRelay = new VoiceRelayChannel();
        if (voiceRelay.isEnabled) {
            this.channels.set(voiceRelay.id, voiceRelay);
        }
    }

    /**
     * Register an additional communication channel at runtime.
     * Used to add channels like the TUI that aren't config-driven.
     */
    public registerChannel(channel: CommunicationChannel): void {
        this.channels.set(channel.id, channel);
    }

    /**
     * Start all enabled channels
     */
    public async start(): Promise<void> {
        if (this.channels.size === 0) {
            if (!listener(this.config.homeDir)?.enabled)
                logger.warn(
                    '⚠️ Nothing can reach Tars. Run tars companion setup, or enable Discord with tars setup.'
                );
            return;
        }

        logger.info(`🚀 Starting ${this.channels.size} communication channel(s)...`);

        const failures: string[] = [];
        let startedChannels = 0;
        for (const channel of this.channels.values()) {
            try {
                channel.onMessage(async (message) => {
                    if (channel.tracksActivity !== false) {
                        this.lastActiveChannelId = channel.id;
                        this.ownerMessageAt = Date.now();
                    }
                    if (this.messageHandler) {
                        await this.messageHandler(message);
                    }
                });

                await channel.start();
                // Only owner-facing channels make Tars reachable; an agent relay must not mask a
                // failed Discord login.
                if (channel.tracksActivity !== false) startedChannels++;
            } catch (error: unknown) {
                const message = error instanceof Error ? error.message : String(error);
                const safeMessage = DLPService.scrub(message);
                failures.push(`${channel.id}: ${safeMessage}`);
                logger.error(`Failed to start channel ${channel.id}: ${safeMessage}`);
            }
        }
        if (startedChannels === 0 && failures.length > 0) {
            throw new Error(
                `No configured communication channel could start (${failures.join('; ')})`
            );
        }
    }

    /**
     * Stop all channels
     */
    public async stop(): Promise<void> {
        logger.info('Stopping all communication channels...');
        for (const channel of this.channels.values()) {
            await channel
                .stop()
                .catch((e) => logger.error(`Error stopping ${channel.id}: ${e.message}`));
        }
    }

    /** Epoch ms of the last inbound message from an owner-facing channel, if any. */
    public get lastOwnerMessageAt(): number | undefined {
        return this.ownerMessageAt;
    }

    /** Whether a channel with this id is registered. */
    public hasChannel(id: string): boolean {
        return this.channels.has(id);
    }

    /** First owner-facing channel; agent channels such as the lane relay are never a fallback. */
    private fallbackChannel(): CommunicationChannel | undefined {
        return Array.from(this.channels.values()).find((c) => c.tracksActivity !== false);
    }

    /**
     * Register a global handler for messages from any channel
     */
    public onMessage(handler: (message: ChannelMessage) => Promise<void>): void {
        this.messageHandler = handler;
    }

    /**
     * Send a proactive notification
     */
    public async notify(content: string, attachments?: string[]): Promise<void> {
        const safeContent = DLPService.scrubTextOrJson(content);
        const primaryChannelId =
            this.lastActiveChannelId || this.config.primaryChannel || 'discord';
        const channel = this.channels.get(primaryChannelId);

        if (channel) {
            await channel.notify(safeContent, attachments);
        } else {
            // Fallback to the first available channel if primary is not found
            const fallback = this.fallbackChannel();
            if (fallback) {
                await fallback.notify(safeContent, attachments);
            } else {
                throw new Error('No active channels are available for notification delivery.');
            }
        }
    }

    /** Explicit routing for worker outbox; never falls back to the last voice/TUI channel. */
    public async notifyTo(channelId: string, content: string): Promise<void> {
        const channel = this.channels.get(channelId);
        if (!channel) throw new Error(`Notification channel unavailable: ${channelId}`);
        await channel.notify(DLPService.scrubTextOrJson(content));
    }

    /**
     * Send a transient status notification that may be edited in place.
     */
    public async sendStatus(content: string): Promise<void> {
        const safeContent = DLPService.scrubTextOrJson(content);
        const primaryChannelId =
            this.lastActiveChannelId || this.config.primaryChannel || 'discord';
        const channel = this.channels.get(primaryChannelId);

        if (channel) {
            await channel.sendStatus(safeContent);
            return;
        }

        const fallback = this.fallbackChannel();
        if (fallback) {
            await fallback.sendStatus(safeContent);
            return;
        }

        throw new Error('No active channels are available for status delivery.');
    }

    /**
     * Edit the last proactive status notification in-place.
     * Returns true if the edit succeeded, false otherwise.
     */
    public async editStatus(content: string): Promise<boolean> {
        const safeContent = DLPService.scrubTextOrJson(content);
        const primaryChannelId =
            this.lastActiveChannelId || this.config.primaryChannel || 'discord';
        const channel = this.channels.get(primaryChannelId);

        if (channel) {
            return channel.editStatus(safeContent);
        }
        // Fallback to the first available channel
        const fallback = this.fallbackChannel();
        if (fallback) {
            return fallback.editStatus(safeContent);
        }
        logger.warn(`No active channels available for status edit.`);
        return false;
    }

    /**
     * Clear the tracked status message on the primary channel.
     */
    public clearStatus(): void {
        const primaryChannelId =
            this.lastActiveChannelId || this.config.primaryChannel || 'discord';
        const channel = this.channels.get(primaryChannelId);

        if (channel) {
            channel.clearStatus();
            return;
        }
        const fallback = this.fallbackChannel();
        if (fallback) {
            fallback.clearStatus();
        }
    }

    /**
     * Get a specific channel by ID
     */
    public getChannel(id: string): CommunicationChannel | undefined {
        return this.channels.get(id);
    }
}

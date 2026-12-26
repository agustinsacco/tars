import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    Client,
    GatewayIntentBits,
    MessageFlags,
    Partials
} from 'discord.js';
import type { DMChannel, Interaction, Message, User } from 'discord.js';

import { Config } from '../../config/config.js';
import type { AttachmentContext } from '../../types/index.js';
import { AttachmentProcessor } from '../../utils/attachment-processor.js';
import { DLPService } from '../../utils/dlp-service.js';
import logger from '../../utils/logger.js';
import type { ChannelMessage, CommunicationChannel } from '../types.js';
import { MessageFormatter } from './message-formatter.js';
import type { MirrorButton, OwnerThread } from './turn-mirror.js';

function getSafeErrorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return DLPService.scrub(message);
}

function rows(buttons: readonly MirrorButton[]): ActionRowBuilder<ButtonBuilder>[] {
    if (!buttons.length) return [];
    return [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
            buttons.map(({ id, label, style }) =>
                new ButtonBuilder()
                    .setCustomId(id)
                    .setLabel(label)
                    .setStyle(style === 'approve' ? ButtonStyle.Success : ButtonStyle.Secondary)
            )
        )
    ];
}

/**
 * Discord Channel Implementation for Tars
 */
export class DiscordChannel implements CommunicationChannel {
    public readonly id = 'discord';
    private readonly config: Config;
    private readonly client: Client;
    private readonly processor: AttachmentProcessor;
    private messageHandler?: (message: ChannelMessage) => Promise<void>;
    private typingIntervals: Map<string, NodeJS.Timeout> = new Map();
    private processedMessages: Set<string> = new Set();

    private approvalHandler?: (id: string, decision: 'approve' | 'decline') => string;
    private undoHandler?: (id: string, revision: number) => string;

    constructor() {
        this.config = Config.getInstance();
        this.processor = new AttachmentProcessor(this.config);

        this.client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.MessageContent,
                GatewayIntentBits.DirectMessages
            ],
            partials: [Partials.Channel, Partials.Message, Partials.User]
        });

        this.setupEventHandlers();
    }

    get isEnabled(): boolean {
        const discordConfig = this.config.channels.discord;
        return discordConfig
            ? discordConfig.enabled && !!this.config.discordToken
            : !!this.config.discordToken;
    }

    /**
     * Start the Discord bot
     */
    async start(): Promise<void> {
        if (!this.isEnabled) {
            logger.info('Discord channel is disabled.');
            return;
        }
        await this.client.login(this.config.discordToken);
    }

    /**
     * Stop the Discord bot
     */
    async stop(): Promise<void> {
        this.client.destroy();
    }

    /** Send a durable proactive notification to the primary contact. */
    public async notify(content: string, attachments?: string[]): Promise<void> {
        await this.sendNotification(content, attachments);
    }

    /** Tool activity is drawn by the turn mirror; other status text is a plain notification. */
    public async sendStatus(content: string): Promise<void> {
        await this.sendNotification(content, undefined);
    }

    public async editStatus(): Promise<boolean> {
        return false;
    }

    public clearStatus(): void {}

    /** Answers a tap on Approve or Decline. Returns the text for the owner. */
    public onApproval(handler: (id: string, decision: 'approve' | 'decline') => string): void {
        this.approvalHandler = handler;
    }

    /** Answers a tap on Undo under a saved memory. Returns the text for the owner. */
    public onUndo(handler: (id: string, revision: number) => string): void {
        this.undoHandler = handler;
    }

    /** The owner's direct message, for the turn mirror. */
    public ownerThread(): OwnerThread {
        const send = async (content: string, buttons?: readonly MirrorButton[]) => {
            const channel = await this.ownerDm();
            const safe = DLPService.scrubTextOrJson(content);
            // A question with buttons is shown exactly as written. Formatting can drop a line.
            const formatted = buttons ? safe : MessageFormatter.format(safe);
            if (formatted.length > 8000) {
                const filePath = this.processor.saveResponse(safe, 'md');
                const sent = await channel.send({
                    content: '📄 **Reply too long for Discord.** See the attached file:',
                    files: [filePath]
                });
                return sent.id;
            }
            let first = '';
            const chunks = MessageFormatter.split(formatted);
            for (const [index, chunk] of chunks.entries()) {
                const sent = await channel.send({
                    content: chunk,
                    allowedMentions: { parse: [] },
                    ...(index === chunks.length - 1 && buttons && { components: rows(buttons) })
                });
                first ||= sent.id;
            }
            return first;
        };
        return {
            post: send,
            edit: async (messageId, content, buttons) => {
                const channel = await this.ownerDm();
                const safe = DLPService.scrubTextOrJson(content);
                const formatted = buttons ? safe : MessageFormatter.format(safe);
                try {
                    await channel.messages.edit(messageId, {
                        content:
                            formatted.length > 1990 ? `${formatted.slice(0, 1980)}\n…` : formatted,
                        ...(buttons && { components: rows(buttons) })
                    });
                    return true;
                } catch (error) {
                    // 10008: the owner deleted the message.
                    if (Reflect.get(Object(error), 'code') === 10008) return false;
                    throw error;
                }
            },
            typing: async () => (await this.ownerDm()).sendTyping()
        };
    }

    private async ownerDm(): Promise<DMChannel> {
        const targetId = this.config.discordOwnerId || this.config.channels.discord?.ownerId;
        if (!targetId) throw new Error('Discord owner ID is not configured.');
        if (!this.client.isReady()) throw new Error('Discord is not connected.');
        const owner = await this.client.users.fetch(targetId);
        return owner.dmChannel ?? (await owner.createDM());
    }

    private async handleInteraction(interaction: Interaction): Promise<void> {
        if (!interaction.isButton()) return;
        const undo = /^undo:([0-9a-f-]{36}):(\d{1,9})$/.exec(interaction.customId);
        if (undo && this.undoHandler && this.isAuthorizedSender(interaction.user.id)) {
            const content = this.undoHandler(`mem_${undo[1]}`, Number(undo[2]));
            await interaction.reply({ content, flags: MessageFlags.Ephemeral });
            return;
        }
        const match = /^approval:([0-9a-f-]{36}):(approve|decline)$/.exec(interaction.customId);
        if (!match || !this.isAuthorizedSender(interaction.user.id) || !this.approvalHandler)
            return;
        const answer = this.approvalHandler(match[1], match[2] as 'approve' | 'decline');
        await interaction.reply({ content: answer, flags: MessageFlags.Ephemeral });
    }

    private async sendNotification(
        content: string,
        attachments: string[] | undefined
    ): Promise<void> {
        const safeContent = DLPService.scrubTextOrJson(content);
        if (!safeContent.trim()) throw new Error('Cannot deliver an empty Discord notification.');
        try {
            const targetId =
                this.config.discordOwnerId || this.config.channels.discord?.ownerId || null;
            if (!targetId) throw new Error('Discord owner ID is not configured.');
            const target: User = await this.client.users.fetch(targetId);
            const formatted = MessageFormatter.format(safeContent);
            const files = attachments || [];

            if (formatted.length > 8000) {
                const filePath = this.processor.saveResponse(safeContent, 'md');
                await target.send({
                    content: `🔔 **Notification** (Response too long, see attached):`,
                    files: [filePath, ...files]
                });
            } else {
                const chunks = MessageFormatter.split(formatted);
                for (let i = 0; i < chunks.length; i++) {
                    await target.send({
                        content: chunks[i],
                        files: i === chunks.length - 1 ? files : []
                    });
                }
            }
        } catch (error: unknown) {
            const safeMessage = getSafeErrorMessage(error);
            logger.error(`Failed to send proactive notification via Discord: ${safeMessage}`);
            throw new Error(`Discord notification delivery failed: ${safeMessage}`);
        }
    }

    /**
     * Register message handler
     */
    public onMessage(handler: (message: ChannelMessage) => Promise<void>): void {
        this.messageHandler = handler;
    }

    /**
     * Setup event handlers
     */
    private setupEventHandlers(): void {
        this.client.once('clientReady', (c) => {
            logger.info(`🚀 Discord channel online as ${c.user.tag}`);
            if (this.config.discordOwnerId) {
                logger.info(`👤 Primary Discord Contact ID: ${this.config.discordOwnerId}`);
            } else {
                logger.warn(
                    '⚠️ No Primary Discord Contact ID is configured. Discord messages will be ignored until you run `tars setup`.'
                );
            }
        });

        this.client.on('messageCreate', this.handleIncomingMessage.bind(this));
        this.client.on('interactionCreate', (interaction) => {
            void this.handleInteraction(interaction).catch((error: unknown) =>
                logger.warn(`[Discord] Button failed: ${getSafeErrorMessage(error)}`)
            );
        });

        // --- DM Rescue Fallback ---
        // discord.js v14 silently drops DMs if the user/channel has no prior cache history
        // on the current instance runtime. We intercept raw packets to rescue them.
        this.client.on('raw', async (packet) => {
            if (packet.t !== 'MESSAGE_CREATE') return;

            const data = packet.d;

            // Only rescue DMs (they lack a guild_id) from real users
            if (data.guild_id || data.author?.bot) return;

            // If the channel IS cached, discord.js will successfully emit the standard
            // 'messageCreate' event. We step entirely out of the way.
            const isCached = this.client.channels.cache.has(data.channel_id);
            if (isCached) return;

            // Channel is uncached. discord.js will drop this. Rescue it manually.
            try {
                logger.debug(
                    `[DM Rescue] Intercepted dropped payload from ${data.author.username}. Hydrating...`
                );
                const channel = await this.client.channels.fetch(data.channel_id);
                if (channel && channel.isTextBased()) {
                    const message = await channel.messages.fetch(data.id);
                    logger.info(
                        `[DM Rescue] Successfully hydrated message. Forwarding to bot logic.`
                    );
                    await this.handleIncomingMessage(message);
                }
            } catch (error: unknown) {
                logger.error(
                    `❌ [DM Rescue] Failed to hydrate dropped message: ${getSafeErrorMessage(error)}`
                );
            }
        });
    }

    /**
     * Internal handler for Discord-specific messages
     */
    private async handleIncomingMessage(message: Message): Promise<void> {
        try {
            // Guard against partial messages with missing author data
            if (!message.author || message.author.bot || !this.messageHandler) return;

            const userPrompt = this.extractPrompt(message);
            if (userPrompt === null || (!userPrompt && message.attachments.size === 0)) return;

            if (!this.isAuthorizedSender(message.author.id)) return;

            // Deduplicate messages (prevent race conditions between 'messageCreate' and 'raw' DM rescue)
            if (this.processedMessages.has(message.id)) {
                logger.debug(`[Discord] Deduplicating message ${message.id}`);
                return;
            }
            this.processedMessages.add(message.id);
            // Cleanup cache after 60 seconds
            setTimeout(() => this.processedMessages.delete(message.id), 60000);

            logger.debug(
                `📥 Received authorized Discord message ${message.id} (${message.content.length} characters, ${message.guildId ? 'guild' : 'DM'})`
            );

            // Handle Attachments
            const attachments: AttachmentContext[] = [];
            if (message.attachments.size > 0) {
                for (const attachment of message.attachments.values()) {
                    try {
                        const filePath = await this.processor.download(attachment);
                        if (attachment.contentType) {
                            attachments.push({
                                path: filePath,
                                mimeType: attachment.contentType
                            });
                        }
                    } catch (error: unknown) {
                        logger.error(
                            `Failed to download Discord attachment: ${getSafeErrorMessage(error)}`
                        );
                    }
                }
            }

            // Map to common ChannelMessage
            const channelMessage: ChannelMessage = {
                id: message.id,
                content: userPrompt,
                replyTo: await this.repliedText(message),
                senderId: message.author.id,
                metadata: { guild: Boolean(message.guildId) },
                senderName: message.author.username,
                channelId: message.channelId,
                attachments,
                reply: async (response: string, outAttachments?: string[]) => {
                    const safeResponse = DLPService.scrubTextOrJson(response);
                    const formatted = MessageFormatter.format(safeResponse);
                    if (formatted.length > 8000) {
                        const filePath = this.processor.saveResponse(safeResponse, 'md');
                        await message.reply({
                            content: `📄 **Response too long** (${formatted.length} chars). See attached file:`,
                            files: [filePath, ...(outAttachments || [])]
                        });
                    } else {
                        const chunks = MessageFormatter.split(formatted);
                        for (let i = 0; i < chunks.length; i++) {
                            await message.reply({
                                content: chunks[i],
                                files: i === chunks.length - 1 ? outAttachments || [] : []
                            });
                        }
                    }
                },
                startTyping: () => {
                    const channelId = message.channelId;
                    if (this.typingIntervals.has(channelId)) return;

                    // Send first one immediately
                    const typingChannel = message.channel;
                    if ('sendTyping' in typingChannel) {
                        typingChannel.sendTyping().catch(() => {});
                        const interval = setInterval(() => {
                            typingChannel.sendTyping().catch(() => {
                                this.stopTypingInternal(channelId);
                            });
                        }, 5000); // Discord typing state lasts ~10s, we refresh every 5s
                        this.typingIntervals.set(channelId, interval);
                    }
                },
                stopTyping: () => {
                    this.stopTypingInternal(message.channelId);
                }
            };

            // Forward to the registered handler (Supervisor via ChannelManager)
            await this.messageHandler(channelMessage);
        } catch (error: unknown) {
            logger.error(`❌ Discord message handler error: ${getSafeErrorMessage(error)}`);
        }
    }

    /** What the owner used Reply on. Missing when Discord no longer has the message. */
    private async repliedText(message: Message): Promise<string | undefined> {
        if (!message.reference?.messageId) return undefined;
        try {
            const { content } = await message.fetchReference();
            return content.trim() || undefined;
        } catch (error: unknown) {
            logger.debug(`[Discord] Replied message not available: ${getSafeErrorMessage(error)}`);
            return undefined;
        }
    }

    /**
     * Verify the sender before mutating message or routing state.
     * Ownership is configured locally; Discord messages never establish trust.
     */
    private isAuthorizedSender(userId: string): boolean {
        const configuredOwnerId =
            this.config.discordOwnerId || this.config.channels.discord?.ownerId;

        if (configuredOwnerId === userId) return true;
        logger.warn(
            configuredOwnerId
                ? `[Discord] Ignoring message from unauthorized user ${userId}.`
                : '[Discord] Ignoring message because no owner ID is configured.'
        );
        return false;
    }

    private stopTypingInternal(channelId: string): void {
        const interval = this.typingIntervals.get(channelId);
        if (interval) {
            clearInterval(interval);
            this.typingIntervals.delete(channelId);
        }
    }

    /**
     * Extract prompt and handle prefix
     */
    private extractPrompt(message: Message): string | null {
        const isDM = !message.guildId;
        const isMentioned = this.client.user && message.mentions.has(this.client.user);

        const customPrefix = `!${this.config.assistantName.toLowerCase()}`;
        const hasCustomCommand = message.content.toLowerCase().startsWith(customPrefix);
        const hasLegacyCommand = message.content.toLowerCase().startsWith('!tars');

        if (!isDM && !isMentioned && !hasCustomCommand && !hasLegacyCommand) return null;

        let prompt = message.content;
        if (hasCustomCommand) {
            prompt = prompt.substring(customPrefix.length);
        } else if (hasLegacyCommand) {
            prompt = prompt.substring(6); // length of '!tars'
        }

        if (isMentioned && this.client.user) {
            prompt = prompt.replace(new RegExp(`<@!?${this.client.user.id}>`, 'g'), '');
        }

        return prompt.trim();
    }
}

import type { Message } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { DiscordChannel } from '../../channels/discord/discord-channel.js';
import type { ChannelMessage } from '../../channels/types.js';
import { Config } from '../../config/config.js';

const discordMocks = vi.hoisted(() => {
    const client = {
        on: vi.fn(),
        once: vi.fn(),
        login: vi.fn(),
        destroy: vi.fn(),
        isReady: () => true,
        user: null as { id: string } | null,
        users: { fetch: vi.fn() },
        channels: {
            cache: new Map<string, unknown>(),
            fetch: vi.fn()
        }
    };

    return {
        client,
        Client: vi.fn(function ClientMock() {
            return client;
        })
    };
});

vi.mock('discord.js', () => ({
    Client: discordMocks.Client,
    GatewayIntentBits: {
        Guilds: 1,
        GuildMessages: 2,
        MessageContent: 3,
        DirectMessages: 4
    },
    Partials: {
        Channel: 1,
        Message: 2,
        User: 3
    },
    MessageFlags: { Ephemeral: 64 },
    ButtonStyle: { Success: 3, Secondary: 2 },
    ButtonBuilder: class {
        readonly data: Record<string, unknown> = {};
        setCustomId(id: string) {
            this.data.id = id;
            return this;
        }
        setLabel(label: string) {
            this.data.label = label;
            return this;
        }
        setStyle(style: number) {
            this.data.style = style;
            return this;
        }
    },
    ActionRowBuilder: class {
        readonly buttons: unknown[] = [];
        addComponents(...parts: unknown[]) {
            this.buttons.push(...parts.flat());
            return this;
        }
    }
}));

interface TestConfig {
    readonly discordToken: string;
    readonly assistantName: string;
    discordOwnerId: string | null;
    readonly homeDir: string;
    readonly channels: {
        discord: {
            enabled: boolean;
            ownerId?: string;
        };
    };
    readonly saveSettings: ReturnType<typeof vi.fn>;
}

interface DiscordChannelHarness {
    readonly client: typeof discordMocks.client;
    readonly processedMessages: Set<string>;
    handleIncomingMessage(message: Message): Promise<void>;
}

interface MessageOptions {
    readonly id?: string;
    readonly content?: string;
    readonly authorId?: string;
    readonly username?: string;
    readonly guildId?: string | null;
    readonly channelId?: string;
    readonly bot?: boolean;
}

function createMessage(options: MessageOptions = {}): Message {
    const username = options.username ?? 'test-user';

    return {
        id: options.id ?? 'message-id',
        content: options.content ?? 'Hello Tars',
        author: {
            id: options.authorId ?? 'owner-id',
            username,
            tag: `${username}#0001`,
            bot: options.bot ?? false
        },
        guildId: options.guildId ?? null,
        channelId: options.channelId ?? 'dm-channel',
        attachments: new Map(),
        mentions: { has: vi.fn(() => false) },
        reply: vi.fn(),
        channel: { sendTyping: vi.fn().mockResolvedValue(undefined) }
    } as unknown as Message;
}

function asHarness(channel: DiscordChannel): DiscordChannelHarness {
    return channel as unknown as DiscordChannelHarness;
}

describe('DiscordChannel trust boundary', () => {
    let config: TestConfig;
    let channel: DiscordChannel;
    let harness: DiscordChannelHarness;
    let handler: Mock<(message: ChannelMessage) => Promise<void>>;

    beforeEach(() => {
        vi.useFakeTimers();
        discordMocks.Client.mockImplementation(function ClientMock() {
            return discordMocks.client;
        });
        discordMocks.client.channels.cache.clear();
        discordMocks.client.user = null;

        config = {
            discordToken: 'test-token',
            assistantName: 'Tars',
            discordOwnerId: 'owner-id',
            homeDir: '/tmp/tars-test',
            channels: { discord: { enabled: true, ownerId: 'owner-id' } },
            saveSettings: vi.fn()
        };
        vi.spyOn(Config, 'getInstance').mockReturnValue(config as unknown as Config);

        channel = new DiscordChannel();
        harness = asHarness(channel);
        handler = vi.fn(async (_message: ChannelMessage): Promise<void> => undefined);
        channel.onMessage(handler);
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.resetAllMocks();
        vi.restoreAllMocks();
    });

    it('processes a direct message from the configured owner only once', async () => {
        // ARRANGE
        const message = createMessage({ id: 'owner-message' });

        // ACT
        await harness.handleIncomingMessage(message);
        await harness.handleIncomingMessage(message);

        // ASSERT
        expect(handler).toHaveBeenCalledOnce();
    });

    it('honors an explicit Discord channel disable even when a token exists', () => {
        // ARRANGE
        config.channels.discord.enabled = false;

        // ACT / ASSERT
        expect(channel.isEnabled).toBe(false);
    });

    it('uses the resolved owner ID when legacy and structured fields are stale', async () => {
        // ARRANGE
        config.channels.discord.ownerId = 'stale-owner-id';
        const message = createMessage({ id: 'resolved-owner-message' });

        // ACT
        await harness.handleIncomingMessage(message);

        // ASSERT
        expect(handler).toHaveBeenCalledOnce();
    });

    it('ignores an unauthorized direct message without mutating routing or dedupe state', async () => {
        // ARRANGE
        const message = createMessage({ id: 'intruder-dm', authorId: 'intruder-id' });

        // ACT
        await harness.handleIncomingMessage(message);

        // ASSERT
        expect(handler).not.toHaveBeenCalled();
        expect(config.saveSettings).not.toHaveBeenCalled();
        expect(harness.processedMessages.has('intruder-dm')).toBe(false);
    });

    it('ignores an addressed guild message from an unauthorized user', async () => {
        // ARRANGE
        const message = createMessage({
            id: 'intruder-guild',
            content: '!tars mutate state',
            authorId: 'intruder-id',
            guildId: 'guild-id',
            channelId: 'guild-channel'
        });

        // ACT
        await harness.handleIncomingMessage(message);

        // ASSERT
        expect(handler).not.toHaveBeenCalled();
        expect(harness.processedMessages.has('intruder-guild')).toBe(false);
    });

    it('does not treat ordinary guild chatter as owner activity', async () => {
        // ARRANGE
        const message = createMessage({
            id: 'guild-chatter',
            content: 'A conversation between humans',
            guildId: 'guild-id',
            channelId: 'guild-channel'
        });

        // ACT
        await harness.handleIncomingMessage(message);

        // ASSERT
        expect(handler).not.toHaveBeenCalled();
        expect(harness.processedMessages.has('guild-chatter')).toBe(false);
    });

    it('never lets the first direct message claim an unconfigured instance', async () => {
        // ARRANGE
        config.discordOwnerId = null;
        config.channels.discord.ownerId = undefined;
        const message = createMessage({
            id: 'first-message',
            authorId: 'first-user',
            channelId: 'first-channel'
        });

        // ACT
        await harness.handleIncomingMessage(message);

        // ASSERT
        expect(config.discordOwnerId).toBeNull();
        expect(config.channels.discord.ownerId).toBeUndefined();
        expect(config.saveSettings).not.toHaveBeenCalled();
        expect(handler).not.toHaveBeenCalled();
        expect(harness.processedMessages.has('first-message')).toBe(false);
    });

    it('also rejects guild messages while ownership is unconfigured', async () => {
        // ARRANGE
        config.discordOwnerId = null;
        config.channels.discord.ownerId = undefined;
        const guildMessage = createMessage({
            id: 'guild-binding-attempt',
            content: '!tars bind me',
            authorId: 'guild-user',
            guildId: 'guild-id',
            channelId: 'guild-channel'
        });

        // ACT
        await harness.handleIncomingMessage(guildMessage);

        // ASSERT
        expect(config.discordOwnerId).toBeNull();
        expect(config.saveSettings).not.toHaveBeenCalled();
        expect(handler).not.toHaveBeenCalled();
        expect(harness.processedMessages.has('guild-binding-attempt')).toBe(false);
    });

    it('always sends proactive notifications by DM to the configured owner', async () => {
        // ARRANGE
        await harness.handleIncomingMessage(
            createMessage({
                id: 'owner-activity',
                content: '!tars status',
                guildId: 'guild-id',
                channelId: 'shared-guild-channel'
            })
        );
        const send = vi.fn().mockResolvedValue({
            id: 'sent-message',
            channelId: 'owner-dm-channel'
        });
        discordMocks.client.users.fetch.mockResolvedValue({ send });

        // ACT
        await channel.notify('Owner-only notification');

        // ASSERT
        expect(discordMocks.client.users.fetch).toHaveBeenCalledWith('owner-id');
        expect(discordMocks.client.channels.fetch).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining('Owner-only notification') })
        );
    });

    it('writes to the owner’s direct message, and reports a message that is gone', async () => {
        const send = vi.fn().mockResolvedValue({ id: 'm1' });
        const edit = vi
            .fn()
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(Object.assign(new Error('Unknown Message'), { code: 10008 }))
            .mockRejectedValueOnce(new Error('Service unavailable'));
        discordMocks.client.users.fetch.mockResolvedValue({
            createDM: async () => ({ send, messages: { edit } })
        });
        const thread = channel.ownerThread();
        const buttons = [
            { id: 'approval:x:approve', label: 'Approve', style: 'approve' as const },
            { id: 'approval:x:decline', label: 'Decline', style: 'decline' as const }
        ];
        const key = `sk-proj-${'a'.repeat(36)}`;
        expect(await thread.post(`Run this? ${key} @everyone`, buttons)).toBe('m1');
        const [sent] = send.mock.calls[0];
        expect(sent.content).not.toContain(key);
        expect(sent.allowedMentions).toEqual({ parse: [] });
        expect(sent.components[0].buttons).toMatchObject([
            { data: { id: 'approval:x:approve', label: 'Approve', style: 3 } },
            { data: { id: 'approval:x:decline', label: 'Decline', style: 2 } }
        ]);
        expect(await thread.edit('m1', 'Approved', [])).toBe(true);
        expect(await thread.edit('m1', 'Approved', [])).toBe(false);
        await expect(thread.edit('m1', 'Approved')).rejects.toThrow('Service unavailable');
        expect(discordMocks.client.users.fetch).toHaveBeenCalledWith('owner-id');
    });

    it('shows every line of a change that waits for approval, and formats other text', async () => {
        const send = vi.fn().mockResolvedValue({ id: 'm1' });
        const edit = vi.fn().mockResolvedValue(undefined);
        discordMocks.client.users.fetch.mockResolvedValue({
            createDM: async () => ({ send, messages: { edit } })
        });
        const thread = channel.ownerThread();
        const change = {
            command: 'cat notes | rm -rf ~/work',
            note: 'alpha | beta',
            text: '* one\n---\n**two'
        };
        const card = `🔐 **Approve this?**\n\`\`\`\n${JSON.stringify(change, null, 2)}\n\`\`\``;
        await thread.post(card, [{ id: 'approval:x:approve', label: 'Approve', style: 'approve' }]);
        expect(send.mock.calls[0][0].content).toBe(card);
        await thread.edit('m1', card, []);
        expect(edit.mock.calls[0][1].content).toBe(card);
        await thread.post('* one');
        expect(send.mock.calls[1][0].content).toBe('• one');
    });

    it('takes an approval only from the owner’s own tap', async () => {
        const approve = vi.fn(() => 'Approved.');
        channel.onApproval(approve);
        const { handleInteraction } = channel as unknown as {
            handleInteraction(interaction: unknown): Promise<void>;
        };
        const id = '3f0c9f43-9a55-4c1e-8c1f-0123456789ab';
        const tap = async (customId: string, user = 'owner-id', button = true) => {
            const reply = vi.fn().mockResolvedValue(undefined);
            await handleInteraction.call(channel, {
                isButton: () => button,
                customId,
                user: { id: user },
                reply
            });
            return reply;
        };
        await tap(`approval:${id}:approve`, 'intruder-id');
        await tap(`approval:${id}:run`);
        await tap('approval:short:approve');
        await tap(`approval:${id}:approve`, 'owner-id', false);
        expect(approve).not.toHaveBeenCalled();
        const reply = await tap(`approval:${id}:approve`);
        expect(approve).toHaveBeenCalledExactlyOnceWith(id, 'approve');
        expect(reply).toHaveBeenCalledWith({ content: 'Approved.', flags: 64 });
    });

    it('undoes a saved memory only for the owner', async () => {
        const undo = vi.fn(() => 'Removed from memory.');
        channel.onUndo(undo);
        const { handleInteraction } = channel as unknown as {
            handleInteraction(interaction: unknown): Promise<void>;
        };
        const id = '3f0c9f43-9a55-4c1e-8c1f-0123456789ab';
        const reply = vi.fn().mockResolvedValue(undefined);
        const tap = (customId: string, user = 'owner-id') =>
            handleInteraction.call(channel, {
                isButton: () => true,
                customId,
                user: { id: user },
                reply
            });
        await tap(`undo:${id}:2`, 'intruder-id');
        await tap(`undo:${id}:`);
        await tap(`undo:mem_${id}:2`);
        expect(undo).not.toHaveBeenCalled();
        await tap(`undo:${id}:2`);
        expect(undo).toHaveBeenCalledExactlyOnceWith(`mem_${id}`, 2);
        expect(reply).toHaveBeenCalledExactlyOnceWith({
            content: 'Removed from memory.',
            flags: 64
        });
    });

    it('reports notification failure when no owner is configured', async () => {
        // ARRANGE
        config.discordOwnerId = null;
        config.channels.discord.ownerId = undefined;

        // ACT / ASSERT
        await expect(channel.notify('Important update')).rejects.toThrow(/owner ID/);
    });

    it('reports Discord API delivery failures to the caller', async () => {
        // ARRANGE
        discordMocks.client.users.fetch.mockRejectedValue(new Error('API unavailable'));

        // ACT / ASSERT
        await expect(channel.notify('Important update')).rejects.toThrow(/API unavailable/);
    });
});

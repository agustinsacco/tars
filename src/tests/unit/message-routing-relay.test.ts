import { describe, expect, it, vi } from 'vitest';

import type { ChannelManager } from '../../channels/channel-manager.js';
import type { ChannelMessage } from '../../channels/types.js';
import type { Config } from '../../config/config.js';
import { wireMessageRouting } from '../../supervisor/bootstrap.js';
import type { SessionManager } from '../../harness/session-manager.js';
import type { Harness, TurnHooks, TurnRequest } from '../../harness/harness.js';
import type { TarsEngine } from '../../harness/tars-engine.js';
import type { TarsOutputHandler } from '../../types/index.js';

type RunScript = (onEvent: TarsOutputHandler) => Promise<void>;

function setup(script: RunScript) {
    let handler: ((message: ChannelMessage) => Promise<void>) | undefined;
    const channelManager = {
        onMessage: vi.fn((registered: (message: ChannelMessage) => Promise<void>) => {
            handler = registered;
        }),
        clearStatus: vi.fn(),
        sendStatus: vi.fn().mockResolvedValue(undefined),
        editStatus: vi.fn().mockResolvedValue(true)
    };
    const submit = vi.fn(async (_turn: TurnRequest, options?: TurnHooks) => {
        await script(async (event) => void (await options?.onEvent?.(event)));
        return '';
    });
    const log = {
        has: vi.fn(() => false),
        running: vi.fn(() => [{ id: 'turn-a' }, { id: 'turn-b' }]),
        cancel: vi.fn(() => true)
    };
    const sessionManager = {
        getStats: vi.fn().mockReturnValue({ sessionId: 's1', lastInputTokens: 1000 }),
        clear: vi.fn().mockResolvedValue(undefined)
    };
    const tarsEngine = { flushSessionMemory: vi.fn(), resetSession: vi.fn() };
    const config = {
        homeDir: '/nonexistent-tars-home',
        contextWindowTokens: 10_000,
        compressionThreshold: 0.6,
        inferenceBackend: 'tars',
        isStatusUpdatesEnabled: () => true
    };
    wireMessageRouting(
        channelManager as unknown as ChannelManager,
        { submit, log } as unknown as Harness,
        sessionManager as unknown as SessionManager,
        tarsEngine as unknown as TarsEngine,
        config as unknown as Config
    );
    const send = async (content: string, relay: boolean, extra: Partial<ChannelMessage> = {}) => {
        const message = {
            content,
            senderId: 'x',
            senderName: 'x',
            channelId: relay ? 'lane-relay' : 'discord',
            ...(relay ? { metadata: { relay: { messageId: 'm' } } } : {}),
            reply: vi.fn().mockResolvedValue(undefined),
            reportError: vi.fn(),
            startTyping: vi.fn(),
            stopTyping: vi.fn(),
            ...extra
        };
        await handler?.(message);
        return message;
    };
    return { channelManager, submit, log, sessionManager, tarsEngine, send };
}

const answer: RunScript = async (onEvent) => {
    await onEvent({ type: 'text', content: 'All done.' });
    await onEvent({ type: 'done' });
};

describe('wireMessageRouting relay branch', () => {
    it('treats a leading slash in relay text as plain text, never a command', async () => {
        // ARRANGE
        const { submit, sessionManager, tarsEngine, send } = setup(answer);

        // ACT
        const message = await send('/reset everything', true);

        // ASSERT
        expect(submit).toHaveBeenCalledOnce();
        expect(submit.mock.calls[0][0].text).toBe('/reset everything');
        expect(sessionManager.clear).not.toHaveBeenCalled();
        expect(tarsEngine.resetSession).not.toHaveBeenCalled();
        expect(message.reply).toHaveBeenCalledWith('All done.');
    });

    it('still runs slash commands from owner channels', async () => {
        // ARRANGE
        const { submit, sessionManager, send } = setup(answer);

        // ACT
        await send('/reset', false);

        // ASSERT
        expect(submit).not.toHaveBeenCalled();
        expect(sessionManager.clear).toHaveBeenCalledOnce();
    });

    it('lets the owner stop every running turn, wherever it started', async () => {
        const { submit, log, send } = setup(answer);
        const message = await send('/stop', false);
        expect(submit).not.toHaveBeenCalled();
        expect(log.cancel.mock.calls).toEqual([['turn-a'], ['turn-b']]);
        expect(message.reply).toHaveBeenCalledWith('⏹️ Stopping.');
    });

    it('gives relay and direct messages the owner’s authority, and server mentions none', async () => {
        const { submit, send } = setup(answer);
        await send('[Relayed message: header]\n\ncheck mail', true, {
            senderName: 'Agent on tony'
        });
        await send('check mail', false, { id: '123' });
        await send('/reset', false, { metadata: { guild: true } });
        const [relay, owner, guest] = submit.mock.calls.map(([turn]) => turn);
        expect(relay).toMatchObject({
            origin: 'relay',
            authority: 'owner',
            from: 'Agent on tony',
            shown: 'check mail',
            text: '[Relayed message: header]\n\ncheck mail'
        });
        expect(owner).toMatchObject({ id: 'discord_123', origin: 'discord', authority: 'owner' });
        expect(owner).not.toHaveProperty('shown');
        expect(guest).toMatchObject({ authority: 'guest', text: '/reset' });
    });

    it('never runs the same Discord message twice', async () => {
        const { submit, log, send } = setup(answer);
        log.has.mockReturnValueOnce(true);
        await send('check mail', false, { id: '123' });
        expect(submit).not.toHaveBeenCalled();
    });

    it('sends no status updates and no context footer for a relay turn', async () => {
        // ARRANGE
        const { channelManager, submit, send } = setup(answer);

        // ACT
        const relay = await send('check mail', true);
        const owner = await send('check mail', false);

        // ASSERT
        expect(submit).toHaveBeenCalledTimes(2);
        // The turn mirror draws Discord activity for turns from every surface.
        expect(channelManager.sendStatus).not.toHaveBeenCalled();
        expect(relay.reply).toHaveBeenCalledWith('All done.');
        expect(owner.reply).toHaveBeenCalledWith(expect.stringMatching(/^All done\.\n\n\*1,000/));
        expect(relay.reportError).not.toHaveBeenCalled();
    });

    it('reports a failed turn through reportError as well as the reply', async () => {
        // ARRANGE
        const { send } = setup(async () => {
            throw new Error("I'm currently working on a task.");
        });

        // ACT
        const message = await send('check mail', true);

        // ASSERT
        expect(message.reply).toHaveBeenCalledWith(
            "❌ **Error:** I'm currently working on a task."
        );
        expect(message.reportError).toHaveBeenCalledWith("I'm currently working on a task.");
    });
});

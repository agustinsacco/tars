import { describe, expect, it, vi } from 'vitest';

import type { ChannelManager } from '../../channels/channel-manager.js';
import type { ChannelMessage } from '../../channels/types.js';
import type { Config } from '../../config/config.js';
import { wireMessageRouting } from '../../supervisor/bootstrap.js';
import type { SessionManager } from '../../supervisor/session-manager.js';
import type { Supervisor } from '../../supervisor/supervisor.js';
import type { TarsEngine } from '../../supervisor/tars-engine.js';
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
    const run = vi.fn(
        async (_content: string, onEvent: TarsOutputHandler, ..._rest: unknown[]) =>
            await script(onEvent)
    );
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
        { run } as unknown as Supervisor,
        sessionManager as unknown as SessionManager,
        tarsEngine as unknown as TarsEngine,
        config as unknown as Config
    );
    const send = async (content: string, relay: boolean) => {
        const message = {
            content,
            senderId: 'x',
            senderName: 'x',
            channelId: relay ? 'lane-relay' : 'discord',
            ...(relay ? { metadata: { relay: { messageId: 'm' } } } : {}),
            reply: vi.fn().mockResolvedValue(undefined),
            reportError: vi.fn(),
            startTyping: vi.fn(),
            stopTyping: vi.fn()
        };
        await handler?.(message);
        return message;
    };
    return { channelManager, run, sessionManager, tarsEngine, send };
}

const answer: RunScript = async (onEvent) => {
    await onEvent({ type: 'text', content: 'All done.' });
    await onEvent({ type: 'done' });
};

describe('wireMessageRouting relay branch', () => {
    it('treats a leading slash in relay text as plain text, never a command', async () => {
        // ARRANGE
        const { run, sessionManager, tarsEngine, send } = setup(answer);

        // ACT
        const message = await send('/reset everything', true);

        // ASSERT
        expect(run).toHaveBeenCalledOnce();
        expect(run.mock.calls[0][0]).toBe('/reset everything');
        expect(sessionManager.clear).not.toHaveBeenCalled();
        expect(tarsEngine.resetSession).not.toHaveBeenCalled();
        expect(message.reply).toHaveBeenCalledWith('All done.');
    });

    it('still runs slash commands from owner channels', async () => {
        // ARRANGE
        const { run, sessionManager, send } = setup(answer);

        // ACT
        await send('/reset', false);

        // ASSERT
        expect(run).not.toHaveBeenCalled();
        expect(sessionManager.clear).toHaveBeenCalledOnce();
    });

    it('sends no status updates and no context footer for a relay turn', async () => {
        // ARRANGE
        const { channelManager, run, send } = setup(answer);

        // ACT
        const relay = await send('check mail', true);
        const owner = await send('check mail', false);

        // ASSERT
        expect(run.mock.calls[0][4]).toBeUndefined();
        expect(run.mock.calls[1][4]).toEqual(expect.any(Function));
        expect(relay.reply).toHaveBeenCalledWith('All done.');
        expect(owner.reply).toHaveBeenCalledWith(expect.stringMatching(/^All done\.\n\n\*1,000/));
        expect(channelManager.clearStatus).toHaveBeenCalledOnce();
        expect(relay.reportError).not.toHaveBeenCalled();
    });

    it('reports an error event through reportError as well as the reply', async () => {
        // ARRANGE
        const { send } = setup(async (onEvent) => {
            await onEvent({ type: 'error', error: 'model unavailable' });
        });

        // ACT
        const message = await send('check mail', true);

        // ASSERT
        expect(message.reply).toHaveBeenCalledWith('❌ **Error:** model unavailable');
        expect(message.reportError).toHaveBeenCalledWith('model unavailable');
    });

    it('reports a thrown supervisor error through reportError', async () => {
        // ARRANGE
        const { send } = setup(async () => {
            throw new Error("I'm currently working on a task.");
        });

        // ACT
        const message = await send('check mail', true);

        // ASSERT
        expect(message.reply).toHaveBeenCalledWith(
            "❌ **Supervisor Error:** I'm currently working on a task."
        );
        expect(message.reportError).toHaveBeenCalledWith("I'm currently working on a task.");
    });
});

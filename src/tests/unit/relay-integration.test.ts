import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// The channel manager reads Config; a stub keeps every test away from any real Tars home.
vi.mock('../../config/config.js', () => ({
    Config: {
        getInstance: vi.fn().mockReturnValue({
            discordToken: '',
            discordOwnerId: null,
            homeDir: '/nonexistent-tars-home',
            channels: {},
            primaryChannel: 'discord'
        })
    }
}));

import { ChannelManager } from '../../channels/channel-manager.js';
import type { ChannelMessage, CommunicationChannel } from '../../channels/types.js';
import type { Config } from '../../config/config.js';
import { RelayClient } from '../../relay/relay-client.js';
import {
    RelayChannel,
    createLaneRelayChannel,
    loadLaneRelaySettings
} from '../../relay/relay-channel.js';
import { wireMessageRouting } from '../../supervisor/bootstrap.js';
import type { SessionManager } from '../../supervisor/session-manager.js';
import type { Supervisor } from '../../supervisor/supervisor.js';
import type { TarsEngine } from '../../supervisor/tars-engine.js';
import type { TarsOutputHandler } from '../../types/index.js';
import { SUPERVISOR_BUSY_MESSAGE } from '../../supervisor/execution-busy-error.js';

const SESSION_ID = '9b2f7a10-0000-4000-8000-0000000000aa';
const origin = {
    kind: 'agent_for_owner' as const,
    host: 'tony',
    laneRef: 'host:h1/lane:5e6f7a8b-0000-4000-8000-000000000000',
    asserted: true as const
};
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempHome(config?: unknown): { home: string; configFilePath: string } {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-int-'));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const configFilePath = path.join(home, 'config.json');
    if (config !== undefined) fs.writeFileSync(configFilePath, JSON.stringify(config));
    return { home, configFilePath };
}

/** Stub supervisor: no engine, no model; run() emits scripted text events like Supervisor.run. */
class ScriptedSupervisor extends EventEmitter {
    readonly prompts: string[] = [];
    readonly statusHandlers: unknown[] = [];
    private busy = false;
    isBusy(): boolean {
        return this.busy;
    }
    async run(
        content: string,
        onEvent: TarsOutputHandler,
        _sessionId?: string,
        _attachments?: unknown,
        onStatus?: unknown
    ): Promise<void> {
        if (this.busy) throw new Error(SUPERVISOR_BUSY_MESSAGE);
        this.busy = true;
        this.prompts.push(content);
        this.statusHandlers.push(onStatus);
        try {
            await new Promise((resolve) => setImmediate(resolve));
            await onEvent({ type: 'text', content: 'Scripted ' });
            await onEvent({ type: 'text', content: 'reply.' });
            await onEvent({ type: 'done' });
        } finally {
            this.busy = false;
            this.emit('idle');
        }
    }
}

function fakeDiscord(): CommunicationChannel & { notify: ReturnType<typeof vi.fn> } {
    return {
        id: 'discord',
        isEnabled: true,
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        notify: vi.fn().mockResolvedValue(undefined),
        sendStatus: vi.fn().mockResolvedValue(undefined),
        editStatus: vi.fn().mockResolvedValue(true),
        clearStatus: vi.fn(),
        onMessage: vi.fn()
    };
}

async function startStack(config?: unknown) {
    const { home, configFilePath } = tempHome(config);
    const supervisor = new ScriptedSupervisor();
    const channelManager = new ChannelManager({ skipDiscord: true });
    const discord = fakeDiscord();
    channelManager.registerChannel(discord);
    const sessionManager = { getStats: () => null };
    wireMessageRouting(
        channelManager,
        supervisor as unknown as Supervisor,
        sessionManager as unknown as SessionManager,
        {} as TarsEngine,
        {
            homeDir: home,
            contextWindowTokens: 10_000,
            compressionThreshold: 0.6,
            inferenceBackend: 'tars',
            isStatusUpdatesEnabled: () => true
        } as unknown as Config
    );
    const relay = createLaneRelayChannel({
        home,
        configFilePath,
        sessionFilePath: path.join(home, 'data', 'session.json'),
        sessionManager,
        supervisor,
        channelManager,
        tarsVersion: '9.9.9'
    });
    if (relay) channelManager.registerChannel(relay);
    await channelManager.start();
    cleanup.push(() => channelManager.stop());
    return { home, supervisor, channelManager, discord, relay };
}

describe('lane relay end to end', () => {
    it('runs send -> working -> completed through the real routing and mirrors with the origin host', async () => {
        // ARRANGE
        const { home, supervisor, channelManager, discord, relay } = await startStack();
        expect(relay).toBeInstanceOf(RelayChannel);
        const socketPath = path.join(home, 'run', 'relay', 'relay.sock');
        expect(relay?.socketPath).toBe(socketPath);
        const client = new RelayClient(socketPath);
        cleanup.push(() => client.close());
        const messageId = randomUUID();

        // ACT
        const sent = await client.request({
            op: 'send',
            messageId,
            text: '/reset and summarise my inbox',
            origin
        });
        expect(sent.ok).toBe(true);
        const { threadId } = sent.data as { threadId: string };
        const waited = await client.request({
            op: 'wait',
            threadId,
            since: 0,
            timeoutMs: 5000
        });
        await vi.waitFor(async () => {
            const page = await client.request({ op: 'replies', threadId });
            expect((page.data as { state: string }).state).toBe('completed');
        });
        await relay?.mirrored();
        const replies = await client.request({ op: 'replies', threadId });

        // ASSERT
        expect(waited.ok).toBe(true);
        const items = (
            replies.data as { items: Array<{ kind: string; state?: string; text?: string }> }
        ).items;
        expect(items.map((item) => item.state ?? item.kind)).toEqual([
            'submitted',
            'working',
            'reply',
            'completed'
        ]);
        expect(items[2].text).toBe('Scripted reply.');
        expect(supervisor.prompts).toHaveLength(1);
        expect(supervisor.prompts[0]).toMatch(
            new RegExp(`^\\[Relayed message: .* host=tony .* msg=${messageId} kind=task\\.`)
        );
        expect(supervisor.prompts[0].endsWith('\n\n/reset and summarise my inbox')).toBe(true);
        expect(supervisor.statusHandlers).toEqual([undefined]);
        const mirrors = discord.notify.mock.calls.map((call) => String(call[0]));
        expect(mirrors).toHaveLength(2);
        expect(mirrors[0]).toContain('**Relay** from an agent on tony (lane 5e6f7a8b)');
        expect(mirrors[1]).toBe(
            `↪ **Tars → tony** (msg ${messageId.slice(0, 8)})\nScripted reply.`
        );
        expect(channelManager.lastOwnerMessageAt).toBeUndefined();
        await channelManager.notify('reminder');
        expect(discord.notify).toHaveBeenLastCalledWith('reminder', undefined);
    });

    it('serves history from the main session through the socket', async () => {
        // ARRANGE
        const { home } = await startStack();
        fs.mkdirSync(path.join(home, 'chats'), { recursive: true });
        fs.writeFileSync(
            path.join(home, 'chats', `${SESSION_ID}.json`),
            JSON.stringify([{ role: 'user', content: 'owner said hi', timestamp: 1 }])
        );
        fs.mkdirSync(path.join(home, 'data'), { recursive: true });
        fs.writeFileSync(
            path.join(home, 'data', 'session.json'),
            JSON.stringify({ sessionId: SESSION_ID })
        );
        const client = new RelayClient(path.join(home, 'run', 'relay', 'relay.sock'));
        cleanup.push(() => client.close());

        // ACT
        const history = await client.request({ op: 'history' });

        // ASSERT
        expect(history.data).toMatchObject({
            sessionId: SESSION_ID,
            turns: [{ turn: 0, role: 'user', text: 'owner said hi' }],
            nextBefore: null
        });
    });

    it('creates no socket and no relay database when disabled in config.json', async () => {
        // ARRANGE / ACT
        const { home, relay } = await startStack({ channels: { laneRelay: { enabled: false } } });

        // ASSERT
        expect(relay).toBeUndefined();
        expect(fs.existsSync(path.join(home, 'run', 'relay'))).toBe(false);
        expect(fs.existsSync(path.join(home, 'data', 'relay'))).toBe(false);
    });

    it('logs and continues when the relay cannot start', async () => {
        // ARRANGE: a file where the socket directory must go
        const { home } = tempHome();
        fs.mkdirSync(path.join(home, 'run'));
        fs.writeFileSync(path.join(home, 'run', 'relay'), 'not a directory');
        const warn = vi.fn();
        const channel = new RelayChannel({
            home,
            settings: loadLaneRelaySettings(path.join(home, 'config.json')),
            supervisor: new ScriptedSupervisor(),
            notifier: { notifyTo: vi.fn() },
            ownerActivity: { lastOwnerMessageAt: undefined },
            tarsVersion: '9.9.9',
            warn
        });
        cleanup.push(() => channel.stop());

        // ACT / ASSERT
        await expect(channel.start()).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Lane relay unavailable'));
        expect(channel.socketPath).toBeUndefined();
    });
});

describe('loadLaneRelaySettings', () => {
    it('is on by default and reads only the config.json block', () => {
        // ARRANGE
        const missing = tempHome();
        const partial = tempHome({ channels: { laneRelay: { ownerQuietSec: 30 } } });
        const off = tempHome({
            channels: { laneRelay: { enabled: false, exposeConversation: false } }
        });
        const invalid = tempHome({ channels: { laneRelay: { enabled: 'yes' } } });
        const warn = vi.fn();

        // ACT / ASSERT
        expect(loadLaneRelaySettings(missing.configFilePath)).toEqual({
            enabled: true,
            explicit: false,
            ownerQuietMs: 60_000,
            exposeConversation: true
        });
        expect(loadLaneRelaySettings(partial.configFilePath)).toEqual({
            enabled: true,
            explicit: false,
            ownerQuietMs: 30_000,
            exposeConversation: true
        });
        expect(loadLaneRelaySettings(off.configFilePath)).toMatchObject({
            enabled: false,
            exposeConversation: false
        });
        expect(loadLaneRelaySettings(invalid.configFilePath, warn).enabled).toBe(false);
        expect(warn).toHaveBeenCalledOnce();
    });

    it('ignores relay settings in the environment', () => {
        // ARRANGE
        const { configFilePath } = tempHome({ channels: { laneRelay: { enabled: false } } });
        vi.stubEnv('LANE_RELAY_ENABLED', 'true');
        vi.stubEnv('TARS_LANE_RELAY_ENABLED', 'true');
        cleanup.push(() => {
            vi.unstubAllEnvs();
        });

        // ACT / ASSERT
        expect(loadLaneRelaySettings(configFilePath).enabled).toBe(false);
    });
});

describe('RelayChannel as a channel', () => {
    it('is never a notification target and does not track activity', async () => {
        // ARRANGE
        const { home } = tempHome();
        const channel = new RelayChannel({
            home,
            settings: {
                enabled: false,
                explicit: false,
                ownerQuietMs: 0,
                exposeConversation: true
            },
            supervisor: new ScriptedSupervisor(),
            notifier: { notifyTo: vi.fn() },
            ownerActivity: { lastOwnerMessageAt: undefined },
            tarsVersion: '9.9.9'
        });
        channel.onMessage(async (_message: ChannelMessage) => undefined);

        // ACT
        await channel.start();
        await channel.notify();

        // ASSERT
        expect(channel.id).toBe('lane-relay');
        expect(channel.tracksActivity).toBe(false);
        expect(channel.isEnabled).toBe(false);
        expect(await channel.editStatus()).toBe(false);
        expect(fs.readdirSync(home)).toEqual([]);
    });
});

describe('createLaneRelayChannel without Discord', () => {
    function deps(configFilePath: string, home: string, warn = vi.fn()) {
        return {
            home,
            configFilePath,
            sessionFilePath: path.join(home, 'data', 'session.json'),
            sessionManager: { getStats: () => null },
            supervisor: new ScriptedSupervisor(),
            channelManager: new ChannelManager({ skipDiscord: true }),
            tarsVersion: '9.9.9',
            warn
        };
    }

    it('keeps the default-on relay off when no Discord channel can mirror it', () => {
        // ARRANGE
        const { home, configFilePath } = tempHome();
        const warn = vi.fn();

        // ACT
        const relay = createLaneRelayChannel(deps(configFilePath, home, warn));

        // ASSERT
        expect(relay).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('no Discord channel'));
    });

    it('runs without Discord when the owner enables it explicitly', () => {
        // ARRANGE
        const { home, configFilePath } = tempHome({ channels: { laneRelay: { enabled: true } } });

        // ACT
        const relay = createLaneRelayChannel(deps(configFilePath, home));

        // ASSERT
        expect(relay?.id).toBe('lane-relay');
    });
});

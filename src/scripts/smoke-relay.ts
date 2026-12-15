/**
 * Isolated lane relay smoke: a real RelayService and RelayDispatcher in a temp home, driven through
 * the built `tars relay` CLI. A stub turn handler, conversation and Discord replace the model and
 * Discord. Never uses the owner home.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ChannelMessage } from '../channels/types.js';
import { RelayDispatcher } from '../relay/relay-dispatcher.js';
import { RelayService, type ConversationReader } from '../relay/relay-service.js';
import { RelayExitCode, RelayLimits } from '../relay/protocol.js';

const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'index.js');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-relay-smoke-'));
const LANE = 'host:5f0c2a9e-3b1d-4c8e-9a7f-2d6b8e1c4f30/lane:9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4';

interface CliRun {
    exitCode: number;
    body: Record<string, unknown>;
}
/** Runs the built CLI asynchronously, so this process can still serve the socket. */
function cli(args: string[], extraEnv: Record<string, string> = {}): Promise<CliRun> {
    return new Promise((resolve, reject) => {
        execFile(
            process.execPath,
            [cliPath, 'relay', ...args],
            {
                cwd: home,
                env: { PATH: process.env.PATH ?? '', TARS_HOME: home, ...extraEnv },
                timeout: 30_000
            },
            (error, stdout, stderr) => {
                const exitCode =
                    error && typeof error.code === 'number' ? error.code : error ? -1 : 0;
                if (exitCode === -1) return reject(error ?? new Error('CLI failed'));
                try {
                    assert.equal(stderr, '', `stderr must stay empty: ${stderr}`);
                    assert.ok(stdout.endsWith('\n') && stdout.indexOf('\n') === stdout.length - 1);
                    assert.ok(Buffer.byteLength(stdout) <= RelayLimits.outputBytes);
                    assert.doesNotMatch(stdout, /[<>&]/);
                    resolve({ exitCode, body: JSON.parse(stdout) as Record<string, unknown> });
                } catch (failure) {
                    reject(failure instanceof Error ? failure : new Error(String(failure)));
                }
            }
        );
    });
}

const prompts: string[] = [],
    mirrors: string[] = [],
    warnings: string[] = [];
const supervisor = Object.assign(new EventEmitter(), { isBusy: () => false });
const notifier = {
    notifyTo: async (channel: string, content: string) => {
        assert.equal(channel, 'discord');
        mirrors.push(content);
    }
};
const conversation: ConversationReader = {
    page: () => ({
        sessionId: null,
        turns: [{ turn: 1, role: 'user', text: 'Smoke turn' }],
        nextBefore: null
    }),
    tail: () => [{ turn: 1, role: 'user', text: 'Smoke turn' }]
};
/** Stub turn: no model. Replies with characters that the CLI must escape. */
async function deliver(message: ChannelMessage): Promise<void> {
    prompts.push(message.content);
    await message.reply('Smoke reply <ok> & done.');
}

const service = new RelayService(home, {
    tarsVersion: '0.0.0-smoke',
    isBusy: () => false,
    conversation,
    warn: (text) => warnings.push(text)
});
const dispatcher = new RelayDispatcher(
    service,
    supervisor,
    notifier,
    { lastOwnerMessageAt: undefined },
    deliver,
    { ownerQuietMs: 0, warn: (text) => warnings.push(text) }
);
try {
    // No socket yet: unavailable (4); with the relay disabled in config.json: disabled (3).
    assert.equal((await cli(['hello'])).exitCode, RelayExitCode.unavailable);
    const configPath = path.join(home, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ channels: { laneRelay: { enabled: false } } }));
    assert.equal((await cli(['hello'])).exitCode, RelayExitCode.disabled);
    fs.rmSync(configPath);

    await service.start();
    dispatcher.start();
    const hello = await cli(['hello']);
    assert.equal(hello.exitCode, 0);
    assert.equal(hello.body.protocol, 1);

    const sent = await cli(['send', '--from-host', 'smoke-host', '--lane', LANE], {
        TARS_RELAY_TEXT_01: 'Smoke message part one, ',
        TARS_RELAY_TEXT_02: 'part two <&>.'
    });
    assert.equal(sent.exitCode, 0);
    const threadId = String(sent.body.threadId);

    let since = 0,
        state = String(sent.body.state);
    for (let round = 0; round < 10 && state !== 'completed'; round++) {
        const waited = await cli([
            'wait',
            '--thread',
            threadId,
            '--since',
            String(since),
            '--timeout',
            '5'
        ]);
        assert.ok([0, RelayExitCode.timedOut].includes(waited.exitCode));
        since = Number(waited.body.nextSince);
        state = String(waited.body.state);
    }
    assert.equal(state, 'completed');

    const replies = await cli(['replies', '--thread', threadId]);
    const items = replies.body.items as Array<{ kind: string; text?: string }>;
    assert.ok(
        items.some((item) => item.kind === 'reply' && item.text === 'Smoke reply <ok> & done.')
    );
    const status = await cli(['status', '--lane', LANE]);
    assert.equal((status.body.message as { state: string }).state, 'completed');
    const context = await cli(['context', '--lane', LANE, '--from-host', 'smoke-host']);
    assert.equal(context.exitCode, 0);
    assert.equal((await cli(['history'])).exitCode, 0);
    assert.equal((await cli(['send', '--text', 'x'])).exitCode, RelayExitCode.usage);

    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /^\[Relayed message: .*host=smoke-host/);
    assert.match(prompts[0], /Smoke message part one, part two <&>\.$/);
    await dispatcher.mirrored();
    assert.ok(mirrors.some((text) => text.includes('smoke-host')));

    dispatcher.stop();
    await service.stop();
    assert.equal((await cli(['hello'])).exitCode, RelayExitCode.unavailable);
    assert.deepEqual(warnings, []);
    console.log(
        JSON.stringify({
            builtCli: true,
            realRelaySocket: true,
            disabledAndUnavailableExitCodes: true,
            sendDispatchReplyRoundTrip: true,
            prompts: prompts.length,
            mirrors: mirrors.length,
            liveModelOrDiscordUsed: false
        })
    );
} finally {
    dispatcher.stop();
    await service.stop();
    fs.rmSync(home, { recursive: true, force: true });
}

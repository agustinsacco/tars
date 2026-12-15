import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
    TEXT_CHUNK_BYTES,
    TEXT_CHUNK_COUNT,
    parseRelayCommand,
    readRelayText,
    relayFailure,
    relaySocketPath,
    runRelay,
    type RelayCliResult
} from '../../cli/commands/relay.js';
import { RelayService, type ConversationReader } from '../../relay/relay-service.js';
import { RelayExitCode, RelayLimits, safeJson } from '../../relay/protocol.js';

const uid = process.getuid?.();
const LANE = 'host:5f0c2a9e-3b1d-4c8e-9a7f-2d6b8e1c4f30/lane:9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4';
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempHome(config?: unknown): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cli-'));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    if (config !== undefined)
        fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
    return home;
}
async function startRelay(conversation?: ConversationReader) {
    const home = tempHome();
    const service = new RelayService(home, { tarsVersion: '9.9.9', conversation });
    await service.start();
    cleanup.push(() => service.stop());
    const run = (args: string[], env: NodeJS.ProcessEnv = {}) => runRelay(args, { home, env, uid });
    return { home, service, run };
}
function output(result: RelayCliResult): Record<string, unknown> {
    expect(result.line).not.toContain('\n');
    expect(Buffer.byteLength(result.line) + 1).toBeLessThanOrEqual(RelayLimits.outputBytes);
    expect(result.line).not.toMatch(/[<>&]/);
    return JSON.parse(result.line) as Record<string, unknown>;
}
function sendArgs(...extra: string[]): string[] {
    return ['send', '--from-host', 'bee1', '--lane', LANE, ...extra];
}
function textEnv(chunks: string[]): NodeJS.ProcessEnv {
    return Object.fromEntries(
        chunks.map((chunk, index) => [
            `TARS_RELAY_TEXT_${String(index + 1).padStart(2, '0')}`,
            chunk
        ])
    );
}

describe('parseRelayCommand', () => {
    it('builds a send operation from origin flags, equals form and env text', () => {
        // ARRANGE
        const messageId = randomUUID(),
            threadId = randomUUID();

        // ACT
        const { operation } = parseRelayCommand(
            sendArgs(
                '--session=sess-1',
                '--agent',
                'pi/claude-opus-5-5',
                '--lineage',
                '1',
                '--unattended',
                '--kind',
                'note',
                '--thread',
                threadId,
                '--message-id',
                messageId,
                '--hops',
                '1',
                '--via',
                'stark/host:a/lane:b, tony/host:c/lane:d'
            ),
            textEnv(['Hello ', 'Tars'])
        );

        // ASSERT
        expect(operation).toEqual({
            op: 'send',
            messageId,
            threadId,
            kind: 'note',
            text: 'Hello Tars',
            origin: {
                kind: 'agent_for_owner',
                host: 'bee1',
                laneRef: LANE,
                sessionId: 'sess-1',
                agent: 'pi/claude-opus-5-5',
                lineage: 1,
                unattended: true,
                asserted: true
            },
            hops: 1,
            via: ['stark/host:a/lane:b', 'tony/host:c/lane:d']
        });
    });

    it('defaults the message id, kind and wait timeout', () => {
        const send = parseRelayCommand(sendArgs('--text', 'hi'), {}).operation;
        expect(send).toMatchObject({ kind: 'task', hops: 0, via: [] });
        expect(send).toHaveProperty('messageId', expect.stringMatching(/^[0-9a-f-]{36}$/));
        expect(send).not.toHaveProperty('origin.unattended');
        const threadId = randomUUID();
        expect(parseRelayCommand(['wait', '--thread', threadId], {}).operation).toEqual({
            op: 'wait',
            threadId,
            timeoutMs: 18_000
        });
        expect(
            parseRelayCommand(['wait', '--thread', threadId, '--timeout', '1700'], {}).operation
        ).toMatchObject({ timeoutMs: 1_700_000 });
    });

    it('maps paging flags per operation', () => {
        const threadId = randomUUID();
        expect(
            parseRelayCommand(['status', '--before', '9', '--limit', '3'], {}).operation
        ).toEqual({ op: 'status', before: 9, limit: 3 });
        expect(
            parseRelayCommand(['replies', '--thread', threadId, '--since', '4'], {}).operation
        ).toEqual({ op: 'replies', threadId, since: 4 });
        expect(
            parseRelayCommand(['history', '--before', '120', '--tools', '--max-bytes', '3000'], {})
                .operation
        ).toEqual({ op: 'history', before: 120, tools: true, maxBytes: 3000 });
        expect(
            parseRelayCommand(['context', '--from-host', 'bee1', '--lane', LANE], {}).operation
        ).toEqual({ op: 'context', host: 'bee1', laneRef: LANE });
    });

    it.each([
        [[], /Usage: tars relay/],
        [['swarm'], /Usage: tars relay/],
        [['send', '--text', 'hi', '--lane', LANE], /needs --from-host/],
        [sendArgs('--text', 'a', '--text', 'b'), /more than once/],
        [sendArgs('--text', 'hi', '--bogus', '1'), /Unknown flag --bogus/],
        [['status', '--since', '1'], /Unknown flag --since/],
        [['replies', '--before', '1'], /Unknown flag --before/],
        [sendArgs('--text', 'hi', 'extra'), /Unexpected argument "extra"/],
        [sendArgs('--text', 'hi', '--unattended=yes'), /takes no value/],
        [sendArgs('--text'), /needs a value/],
        [sendArgs('--text', 'hi', '--hops', '-1'), /non-negative integer/],
        [sendArgs('--text', 'hi', '--kind', 'order'), /Invalid kind/],
        [sendArgs('--text', 'hi', '--thread', 'nope'), /Invalid threadId/],
        [['wait', '--thread', randomUUID(), '--timeout', '1701'], /at most 1700 seconds/],
        [['cancel'], /needs --message-id/],
        [['history', '--limit', '11'], /Invalid limit/]
    ])('rejects %j', (args, error) => {
        expect(() => parseRelayCommand(args, {})).toThrow(error);
    });
});

describe('readRelayText', () => {
    it('joins env chunks in numeric order, not insertion order', () => {
        const env = { TARS_RELAY_TEXT_02: 'world', TARS_RELAY_TEXT_01: 'hello ' };
        expect(readRelayText(undefined, env)).toBe('hello world');
    });

    it('accepts 14 full chunks (7,000 bytes) and --text up to 400 bytes', () => {
        const chunks = Array.from({ length: TEXT_CHUNK_COUNT }, () => 'x'.repeat(TEXT_CHUNK_BYTES));
        expect(readRelayText(undefined, textEnv(chunks))).toHaveLength(RelayLimits.textBytes);
        expect(readRelayText('é'.repeat(200), {})).toHaveLength(200);
    });

    it.each([
        [
            'a gap',
            undefined,
            { TARS_RELAY_TEXT_01: 'a', TARS_RELAY_TEXT_03: 'c' },
            /_02 is missing/
        ],
        ['a missing first chunk', undefined, { TARS_RELAY_TEXT_02: 'b' }, /_01 is missing/],
        ['chunk 15', undefined, { TARS_RELAY_TEXT_15: 'x' }, /Unknown text variable/],
        ['an unpadded name', undefined, { TARS_RELAY_TEXT_1: 'x' }, /Unknown text variable/],
        [
            'an oversized chunk',
            undefined,
            { TARS_RELAY_TEXT_01: 'x'.repeat(TEXT_CHUNK_BYTES + 1) },
            /limited to 500 bytes/
        ],
        ['both forms', 'hi', { TARS_RELAY_TEXT_01: 'x' }, /not both/],
        ['--text over 400 bytes', 'é'.repeat(201), {}, /limited to 400 bytes/],
        [
            'U+FFFD from a split character',
            undefined,
            { TARS_RELAY_TEXT_01: 'ab\uFFFD', TARS_RELAY_TEXT_02: 'cd' },
            /U\+FFFD/
        ],
        ['blank text', '  \n ', {}, /empty/],
        ['no text', undefined, { OTHER: 'x' }, /needs --text or TARS_RELAY_TEXT_01/]
    ])('rejects %s', (_name, flag, env, error) => {
        expect(() => readRelayText(flag, env)).toThrow(error);
    });

    it('never reads stdin', () => {
        const source = fs.readFileSync(path.join('src', 'cli', 'commands', 'relay.ts'), 'utf8');
        expect(source).not.toMatch(/process\.stdin|readline/);
    });
});

describe('Phosphor argv budget', () => {
    it('keeps a maximal send command, text in env, under 1,536 argv bytes', () => {
        // ARRANGE: every origin flag at a realistic maximum; via has two full host/laneRef hops.
        const argv = [
            'tars',
            'relay',
            ...sendArgs(
                '--session',
                randomUUID(),
                '--agent',
                'pi/claude-opus-5-5 (thinking: high, routine lane)'.padEnd(64, '.'),
                '--lineage',
                '1',
                '--unattended',
                '--kind',
                'task',
                '--thread',
                randomUUID(),
                '--message-id',
                randomUUID(),
                '--hops',
                '2',
                '--via',
                `stark-workstation/${LANE},tony-laptop/${LANE}`
            )
        ];
        const chunks = Array.from({ length: TEXT_CHUNK_COUNT }, () => 'y'.repeat(TEXT_CHUNK_BYTES));

        // ACT
        const command = parseRelayCommand(argv.slice(2), textEnv(chunks));
        const argvBytes = argv.reduce((sum, arg) => sum + Buffer.byteLength(arg) + 1, 0);

        // ASSERT: count a NUL per item to be conservative.
        expect(command.operation).toMatchObject({ op: 'send' });
        expect(argvBytes).toBeLessThan(1536);
        // The same command still fits with the longest --text instead of env chunks.
        expect(argvBytes + '--text'.length + 1 + 400 + 1).toBeLessThan(1536);
    });
});

describe('relay CLI output', () => {
    it('escapes & < > so HTML-escaping wrappers cannot change the parsed value', () => {
        const result = relayFailure('internal', 'a <b> & "c"\n');
        expect(result.line).toBe(
            '{"ok":false,"code":"internal","error":"a \\u003cb\\u003e \\u0026 \\"c\\"\\n"}'
        );
        expect(JSON.parse(result.line)).toEqual({
            ok: false,
            code: 'internal',
            error: 'a <b> & "c"\n'
        });
        expect(safeJson({ html: '<&>' })).toBe('{"html":"\\u003c\\u0026\\u003e"}');
    });

    it('cuts long error text so even an escaped error line fits the cap', () => {
        const result = relayFailure('bad_request', '<'.repeat(5000));
        expect(result.exitCode).toBe(RelayExitCode.usage);
        expect(output(result).error).toMatch(/…$/);
    });
});

describe('relay CLI exit codes', () => {
    it('is unavailable (4) when the socket is missing and the relay is enabled', async () => {
        const result = await runRelay(['hello'], { home: tempHome(), env: {}, uid });
        expect(result.exitCode).toBe(RelayExitCode.unavailable);
        expect(output(result)).toMatchObject({
            ok: false,
            code: 'unavailable',
            error: expect.stringMatching(/Never start or restart Tars/)
        });
    });

    it('is disabled (3) when the socket is missing and config.json disables the relay', async () => {
        const home = tempHome({ channels: { laneRelay: { enabled: false } } });
        const result = await runRelay(['hello'], { home, env: {}, uid });
        expect(result.exitCode).toBe(RelayExitCode.disabled);
        expect(output(result)).toMatchObject({ ok: false, code: 'disabled' });
    });

    it('reports an invalid laneRelay block as disabled, like the supervisor does', async () => {
        const home = tempHome({ channels: { laneRelay: { enabled: 'yes' } } });
        const result = await runRelay(['hello'], { home, env: {}, uid });
        expect(result.exitCode).toBe(RelayExitCode.disabled);
        expect(output(result).error).toMatch(/invalid/);
    });

    it('is bad usage (2) before touching the socket', async () => {
        const result = await runRelay(['send', '--text', 'hi'], { home: tempHome(), env: {}, uid });
        expect(result.exitCode).toBe(RelayExitCode.usage);
        expect(output(result)).toMatchObject({ code: 'bad_request' });
    });

    it('refuses to run as root (4)', async () => {
        const result = await runRelay(['hello'], { home: tempHome(), env: {}, uid: 0 });
        expect(result.exitCode).toBe(RelayExitCode.unavailable);
        expect(output(result).error).toMatch(/root/);
    });

    it('refuses a socket owned by another uid, a symlink, or a non-socket (4)', async () => {
        // ARRANGE
        const { home } = await startRelay();
        const linked = tempHome();
        fs.mkdirSync(path.join(linked, 'run', 'relay'), { recursive: true });
        fs.symlinkSync(relaySocketPath(home), relaySocketPath(linked));
        const plain = tempHome();
        fs.mkdirSync(path.join(plain, 'run', 'relay'), { recursive: true });
        fs.writeFileSync(relaySocketPath(plain), '');

        // ACT
        const otherUid = await runRelay(['hello'], {
            home,
            env: {},
            uid: (uid ?? 1000) + 1
        });
        const symlink = await runRelay(['hello'], { home: linked, env: {}, uid });
        const file = await runRelay(['hello'], { home: plain, env: {}, uid });

        // ASSERT
        expect(otherUid.exitCode).toBe(RelayExitCode.unavailable);
        expect(output(otherUid).error).toMatch(/not owned by the current user/);
        expect(output(symlink).error).toMatch(/not a socket/);
        expect(output(file).error).toMatch(/not a socket/);
    });

    it('is unavailable (4) when the socket exists but nobody accepts', async () => {
        // ARRANGE: a socket file left behind by a process that exited without closing it.
        const home = tempHome();
        const socketPath = relaySocketPath(home);
        fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
        execFileSync(process.execPath, [
            '-e',
            `require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => process.exit(0))`
        ]);
        expect(fs.lstatSync(socketPath).isSocket()).toBe(true);

        // ACT
        const result = await runRelay(['hello'], { home, env: {}, uid });

        // ASSERT
        expect(result.exitCode).toBe(RelayExitCode.unavailable);
        expect(output(result).code).toBe('unavailable');
    });
});

describe('tars relay against a real RelayService', () => {
    it('round-trips hello, send, status, replies, wait, cancel and context', async () => {
        // ARRANGE
        const { service, run } = await startRelay();
        const messageId = randomUUID();

        // ACT / ASSERT: hello
        const hello = await run(['hello']);
        expect(hello.exitCode).toBe(0);
        expect(output(hello)).toMatchObject({ ok: true, protocol: 1, tarsVersion: '9.9.9' });

        // send with env chunks, then the same id again (idempotent retry)
        const env = textEnv(['Check my ', 'calendar <today> & tomorrow']);
        const sent = output(await run(sendArgs('--message-id', messageId), env));
        expect(sent).toMatchObject({ ok: true, messageId, state: 'submitted', position: 1 });
        const threadId = sent.threadId as string;
        const retried = output(await run(sendArgs('--message-id', messageId), env));
        expect(retried).toMatchObject({ ok: true, messageId, threadId });
        const changed = await run(sendArgs('--message-id', messageId, '--text', 'other'));
        expect(changed.exitCode).toBe(RelayExitCode.rejected);
        expect(output(changed).code).toBe('conflict');
        expect(service.store.nextSubmitted()?.text).toBe('Check my calendar <today> & tomorrow');

        // a dispatcher stand-in completes the turn with a reply
        service.store.transition(messageId, 'working');
        service.store.appendReply(messageId, 'Two meetings <b>today</b> & one tomorrow.');
        service.store.transition(messageId, 'completed');

        const status = output(await run(['status', '--thread', threadId]));
        expect(status).toMatchObject({ ok: true, busy: false, message: { state: 'completed' } });
        const replies = output(await run(['replies', '--thread', threadId]));
        expect(replies.items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    kind: 'reply',
                    text: 'Two meetings <b>today</b> & one tomorrow.'
                })
            ])
        );
        const waited = await run(['wait', '--thread', threadId, '--since', '0']);
        expect(waited.exitCode).toBe(0);
        expect(output(waited)).toMatchObject({ ok: true, timedOut: false });

        // wait past the end: exit 6, data still printed
        const since = String(replies.nextSince);
        const timedOut = await run([
            'wait',
            '--thread',
            threadId,
            '--since',
            since,
            '--timeout',
            '0'
        ]);
        expect(timedOut.exitCode).toBe(RelayExitCode.timedOut);
        expect(output(timedOut)).toMatchObject({ ok: true, timedOut: true, items: [] });

        // cancel: completed is not cancelable (5); a submitted message is
        const late = await run(['cancel', '--message-id', messageId]);
        expect(late.exitCode).toBe(RelayExitCode.rejected);
        expect(output(late).code).toBe('not_cancelable');
        const second = output(await run(sendArgs('--text', 'never mind')));
        const canceled = await run(['cancel', '--message-id', second.messageId as string]);
        expect(output(canceled)).toMatchObject({ ok: true, state: 'canceled' });

        // context for this lane
        const context = await run(['context', '--lane', LANE, '--from-host', 'bee1']);
        expect(context.exitCode).toBe(0);
        expect(output(context)).toMatchObject({ ok: true, tars: { version: '9.9.9' } });

        // history without a conversation reader is unavailable (4)
        const history = await run(['history']);
        expect(history.exitCode).toBe(RelayExitCode.unavailable);
    });

    it('rejects a hop count at the limit with exit 5', async () => {
        const { run } = await startRelay();
        const result = await run(sendArgs('--text', 'loop?', '--hops', '3'));
        expect(result.exitCode).toBe(RelayExitCode.rejected);
        expect(output(result).code).toBe('rejected_hops');
    });

    it('never prints more than 5,500 bytes, even when escaping inflates a page', async () => {
        // ARRANGE: replies full of characters that safeJson expands six-fold.
        const { service, run } = await startRelay();
        const sent = output(await run(sendArgs('--text', 'dump it')));
        const messageId = sent.messageId as string,
            threadId = sent.threadId as string;
        service.store.transition(messageId, 'working');
        for (let index = 0; index < 6; index++)
            service.store.appendReply(messageId, '<&>'.repeat(1300));
        service.store.appendReply(messageId, 'plain '.repeat(2000));
        service.store.transition(messageId, 'completed');

        // ACT
        const results = await Promise.all([
            run(['replies', '--thread', threadId]),
            run(['replies', '--thread', threadId, '--max-bytes', '5500']),
            run(['wait', '--thread', threadId]),
            run(['status', '--thread', threadId, '--limit', '20']),
            run(['context', '--max-bytes', '5500'])
        ]);

        // ASSERT
        for (const result of results) {
            expect(result.exitCode).toBe(0);
            expect(output(result).ok).toBe(true);
        }
        const page = output(results[0]);
        expect((page.items as unknown[]).length).toBeGreaterThan(0);
        expect(page.more).toBe(true);
    });

    it('prints a valid error object when a page cannot be made small enough', async () => {
        // ARRANGE: a reader that ignores maxBytes.
        const conversation: ConversationReader = {
            page: () => ({ turns: [{ turn: 1, text: '<'.repeat(20_000) }], nextBefore: null }),
            tail: () => []
        };
        const { run } = await startRelay(conversation);

        // ACT
        const result = await run(['history']);

        // ASSERT
        expect(result.exitCode).toBe(RelayExitCode.internal);
        expect(output(result)).toMatchObject({ ok: false, code: 'internal' });
    });
});

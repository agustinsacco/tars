import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleVoiceManagement, runVoiceCli } from '../voice/management.js';

const { run, question, close } = vi.hoisted(() => ({
    run: vi.fn(),
    question: vi.fn(),
    close: vi.fn()
}));
vi.mock('node:child_process', () => ({ execFile: run }));
vi.mock('node:os', () => ({ userInfo: () => ({ uid: 1234, homedir: '/owner' }) }));
vi.mock('node:readline/promises', () => ({ createInterface: () => ({ question, close }) }));
vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));

function respond(data: unknown) {
    run.mockImplementationOnce((_exe, _args, _options, callback) =>
        callback(null, { stdout: JSON.stringify(data) })
    );
}

const home = '/private/host';
const get = () => handleVoiceManagement(home, 'GET', '/v2/speech/status', undefined);

describe('local speech management', () => {
    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetAllMocks();
    });

    it('rejects unsupported methods, operations, extra inputs and missing consent before spawning', async () => {
        for (const [method, command, body] of [
            ['GET', 'setup', { consent: true }],
            ['POST', 'status', {}],
            ['POST', 'setup', undefined],
            ['POST', 'setup', { consent: 'true' }],
            ['POST', 'setup', { consent: true, path: '/tmp' }],
            ['POST', 'start', { command: 'anything' }],
            ['POST', 'stop', []],
            ['POST', '../start', {}],
            ['POST', 'install', {}],
            ['GET', 'status', { logs: true }]
        ] as const) {
            await expect(
                handleVoiceManagement(home, method, `/v2/speech/${command}`, body)
            ).rejects.toThrow();
        }
        expect(run).not.toHaveBeenCalled();
    });

    it('only supplies fixed arguments and a private environment, and never returns diagnostics', async () => {
        respond({ service: 'none', busy: true, step: 'whisper', action: 'setup', token: 'secret' });
        const result = await handleVoiceManagement(home, 'POST', '/v2/speech/setup', {
            consent: true
        });
        expect(result).toMatchObject({
            busy: true,
            failed: false,
            message: expect.stringMatching(/Whisper/)
        });
        expect(result).not.toHaveProperty('token');
        expect(run).toHaveBeenCalledWith(
            '/usr/bin/python3',
            ['-I', '-B', expect.stringMatching(/services\/voice\/manage.py$/), home, 'setup'],
            {
                env: { HOME: '/owner', PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: '/run/user/1234' },
                maxBuffer: 4096,
                timeout: 7000,
                killSignal: 'SIGKILL'
            },
            expect.any(Function)
        );
        respond({ step: 'secret' });
        run.mockImplementationOnce((_exe, _args, _options, callback) => callback(Error('secret')));
        for (const status of [await get(), await get()]) {
            expect(status.failed).toBe(true);
            expect(JSON.stringify(status)).not.toContain('secret');
        }
    });

    it('coalesces simultaneous polls and reports external auto-start without changing it', async () => {
        respond({ step: 'idle', service: 'external', ready: true, running: true, autostart: true });
        const [status, exit] = await Promise.all([get(), runVoiceCli(home, [])]);
        expect(run).toHaveBeenCalledTimes(1);
        expect(status.ready).toBe(true);
        expect(exit).toBe(0);
        expect(console.log).toHaveBeenCalledWith(
            expect.stringContaining('auto-start on (operator controlled)')
        );
    });

    it('does not silently accept CLI consent or extra options', async () => {
        const stdin = process.stdin.isTTY;
        const stderr = process.stderr.isTTY;
        try {
            process.stdin.isTTY = false;
            expect(await runVoiceCli(home, ['setup'])).toBe(1);
            expect(await runVoiceCli(home, ['setup', '--yes', '--runtime'])).toBe(1);
            expect(await runVoiceCli(home, ['start', '--yes'])).toBe(1);
            process.stdin.isTTY = process.stderr.isTTY = true;
            question.mockResolvedValueOnce('N');
            expect(await runVoiceCli(home, ['setup'])).toBe(1);
            expect(close).toHaveBeenCalledOnce();
            expect(run).not.toHaveBeenCalled();
        } finally {
            process.stdin.isTTY = stdin;
            process.stderr.isTTY = stderr;
        }
    });

    it('waits for setup and reports failed test results without exposing a transcript', async () => {
        respond({ action: 'setup', step: 'runtime', busy: true });
        respond({ action: 'setup', step: 'done', service: 'managed', running: true, ready: true });
        expect(await runVoiceCli(home, ['setup', '--yes'])).toBe(0);
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('isolated Python'));
        respond({ action: 'test', step: 'test-error', transcript: 'secret' });
        expect(await runVoiceCli(home, ['test'])).toBe(1);
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Speech test failed'));
        expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('secret');
    });
});

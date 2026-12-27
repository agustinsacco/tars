import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';

const run = promisify(execFile);
const manager = fileURLToPath(new URL('../../services/voice/manage.py', import.meta.url));
const commands = z.enum(['status', 'setup', 'start', 'stop', 'restart', 'test']);
type Command = z.infer<typeof commands>;
const messages = {
    idle: '',
    queued: 'Starting speech operation…',
    runtime: 'Installing verified speech libraries in an isolated Python environment…',
    whisper: 'Downloading and verifying multilingual Whisper small…',
    piper: 'Downloading and verifying Piper Lessac (US English)…',
    unit: 'Creating the local speech user service…',
    starting: 'Starting local speech…',
    stopping: 'Stopping local speech…',
    warming: 'Loading speech models. This can take four minutes…',
    testing: 'Synthesizing and transcribing a sample on the host…',
    tested: 'Speech test passed. Both synthesis and transcription worked.',
    done: ''
};
const problems = {
    platform: 'Setup needs Linux x86-64, glibc 2.28+, and Python 3.10–3.12 with venv.',
    manager: 'Sign in as the Tars user on Linux and check that systemctl --user is available.',
    bridge: 'Use an unprivileged Linux account with /usr/bin/python3 and a running systemd user manager.',
    path: 'Choose a shorter Tars home. The speech socket path must fit in 107 bytes.',
    private: 'Check that the voice folder belongs to the Tars user and has permissions 0700.',
    interrupted: 'The last speech operation was interrupted. Retry it to continue.',
    conflict:
        'Another speech installation was found. Check the existing service on the host. Nothing was replaced.',
    missing: 'Set up speech on this host first.',
    cold: 'Speech is not ready. Check the user service and try restarting it.',
    verification:
        'Speech file verification failed. Check the managed files on the host before retrying.',
    'runtime-error': 'Check Python venv, free space, and access to PyPI, then retry setup.',
    download: 'Check free space and access to Hugging Face, then retry setup.',
    'service-error':
        'Check the tars-voice user unit and the systemd user manager on the host, then retry.',
    'test-error':
        'Speech test failed. Wait for current voice requests to finish or restart speech and retry.'
};
const descriptions = { ...messages, ...problems };
const response = z.object({
    service: z
        .enum(['managed', 'external', 'manual', 'none', 'unavailable'])
        .default('unavailable'),
    running: z.boolean().default(false),
    ready: z.boolean().default(false),
    autostart: z.boolean().default(false),
    busy: z.boolean().default(false),
    action: commands.default('status'),
    step: z.enum(Object.keys(descriptions) as (keyof typeof descriptions)[])
});

function publicStatus(value: unknown) {
    const parsed = response.safeParse(value);
    const { step, ...status } = parsed.success ? parsed.data : response.parse({ step: 'bridge' });
    return { ...status, failed: Object.hasOwn(problems, step), message: descriptions[step] };
}

export type SpeechStatus = ReturnType<typeof publicStatus>;
const pending = new Map<string, Promise<SpeechStatus>>();

async function invoke(home: string, action: Command): Promise<SpeechStatus> {
    try {
        if (process.platform !== 'linux') return publicStatus({ step: 'platform' });
        const { homedir, uid } = userInfo();
        if (!uid) return publicStatus({ step: 'bridge' });
        const { stdout } = await run('/usr/bin/python3', ['-I', '-B', manager, home, action], {
            env: { PATH: '/usr/bin:/bin', HOME: homedir, XDG_RUNTIME_DIR: `/run/user/${uid}` },
            timeout: 7000,
            maxBuffer: 4096,
            killSignal: 'SIGKILL'
        });
        return publicStatus(JSON.parse(stdout));
    } catch {
        // No child output, paths, environment or provider diagnostics cross the client boundary.
        return publicStatus({ step: 'bridge' });
    }
}

export async function handleVoiceManagement(
    home: string,
    method: string,
    path: string,
    body: unknown
): Promise<SpeechStatus> {
    const match = /^\/v2\/speech\/([a-z]+)$/.exec(path);
    const action = commands.parse(match?.[1]);
    if (method !== (action === 'status' ? 'GET' : 'POST')) throw Error('Unknown speech operation');
    if (action === 'setup') z.strictObject({ consent: z.literal(true) }).parse(body);
    else z.strictObject({}).optional().parse(body);

    const root = resolve(home);
    // Coalesce polling and bound bridge processes. CLI and server jobs also share a disk lock.
    const key = `${root}:${action}`;
    const current = pending.get(key);
    if (current) return current;
    const job = invoke(root, action).finally(() => pending.delete(key));
    pending.set(key, job);
    return job;
}

export const usage = `tars voice status
  tars voice setup [--yes]
  tars voice start | stop | restart | test
  tars voice realtime status | start | stop | restart | disable
  tars voice realtime install --yes [cpu|vulkan]
  tars voice realtime enable --yes [cpu|vulkan]
  tars voice realtime configure <auto|en|es> <480-1500>
  tars voice studio status | test
  tars voice studio install <model> --yes
  tars voice studio load <model>
  tars voice studio use <model> [speaker or description] [seed]
  tars voice intelligence status
  tars voice intelligence preset <Fast|Balanced|Thoughtful>
  tars voice intelligence test <scenario>
  tars voice intelligence config <revision>   (settings JSON on standard input)
  tars voice intelligence restore <revision>`;
function describe(status: SpeechStatus) {
    const state = status.ready ? 'ready' : status.running ? 'running, not ready' : 'stopped';
    const auto =
        status.service === 'managed' || status.service === 'external'
            ? ` · auto-start ${status.autostart ? 'on' : 'off'}${status.service === 'external' ? ' (operator controlled)' : ''}`
            : '';
    return [`Local speech: ${status.service} · ${state}${auto}`, status.message]
        .filter(Boolean)
        .join('\n');
}

export async function runVoiceCli(home: string, args: string[]): Promise<number> {
    const [command = 'status', flag] = args;
    if ((command === 'help' || command === '--help') && args.length === 1) {
        console.log(usage);
        return 0;
    }
    const parsed = commands.safeParse(command);
    if (
        !parsed.success ||
        (args.length > 1 && !(command === 'setup' && args.length === 2 && flag === '--yes'))
    ) {
        console.error(usage);
        return 1;
    }
    if (command === 'setup') {
        console.log(
            'Download verified CPU speech libraries from PyPI and Whisper small + Piper Lessac (US English) from Hugging Face. Allow 2 GB free. Enable speech at user login. Piper runtime: GPL-3.0. Review the voice terms in services/voice/README.md.'
        );
        if (!flag) {
            if (!process.stdin.isTTY || !process.stderr.isTTY) {
                console.error('Run setup in a terminal or use setup --yes to consent.');
                return 1;
            }
            const prompt = createInterface({ input: process.stdin, output: process.stderr });
            try {
                if (
                    !/^y(es)?$/i.test(
                        (await prompt.question('Install and start local speech? [y/N] ')).trim()
                    )
                )
                    return 1;
            } finally {
                prompt.close();
            }
        }
    }
    let status = await handleVoiceManagement(
        home,
        command === 'status' ? 'GET' : 'POST',
        `/v2/speech/${command}`,
        command === 'setup' ? { consent: true } : undefined
    );
    let previous = '';
    const deadline = Date.now() + 36 * 60_000;
    while (
        command !== 'status' &&
        status.busy &&
        status.action === command &&
        Date.now() < deadline
    ) {
        if (status.message && previous !== status.message) console.log(status.message);
        previous = status.message;
        await delay(2000);
        status = await handleVoiceManagement(home, 'GET', '/v2/speech/status', undefined);
    }
    console.log(describe(status));
    return status.failed || (command !== 'status' && (status.busy || status.action !== command))
        ? 1
        : 0;
}

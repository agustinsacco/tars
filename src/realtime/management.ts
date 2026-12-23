import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { GatewayError } from '../gateway/gateway-types.js';
import { probeEngine } from './engine.js';
import { liveSettings, saveLiveSettings, liveOptions } from '../companion/preferences.js';

const manager = fileURLToPath(new URL('../../services/voice/live_service.py', import.meta.url));
const run = promisify(execFile);
const backend = z.enum(['vulkan', 'cpu']);
const basic = z.enum(['start', 'stop', 'restart', 'disable']);
const command = z.union([
    z.strictObject({ action: z.literal('configure'), ...liveOptions.shape }),
    z.strictObject({ action: z.literal('install'), consent: z.literal(true), backend }),
    z.strictObject({ action: z.literal('enable'), backend }),
    z.strictObject({ action: basic })
]);
const profileLabel = z.string().regex(/^[a-z0-9._-]{1,64}$/i);
const status = z.object({
    model: z
        .object({
            id: profileLabel,
            quantization: profileLabel,
            runtime: profileLabel,
            build: profileLabel,
            nativeTools: z.boolean(),
            thinking: z.boolean(),
            maxContext: z.number().int().positive(),
            minimumMiB: z.number().int().positive()
        })
        .optional(),
    stage: z.literal('downloading').optional(),
    received: z.number().int().nonnegative().optional(),
    total: z.number().int().nonnegative().optional(),
    installed: z.boolean(),
    backends: z.array(backend).max(2).optional(),
    enabled: z.boolean(),
    running: z.boolean(),
    supported: z.boolean(),
    backend,
    availableMiB: z.number().nonnegative(),
    freeMiB: z.number().nonnegative(),
    problem: z.string().nullish()
});
const fallback = {
    stage: undefined,
    installed: false,
    enabled: false,
    running: false,
    supported: false,
    backend: 'cpu' as const,
    availableMiB: 0,
    freeMiB: 0,
    problem: 'Live setup needs Linux x86-64, Python 3.12, Bubblewrap and a user service manager.'
};
const progress = z.object({ received: z.number().nonnegative(), total: z.number().nonnegative() });
type Task = {
    stage: 'downloading' | 'starting' | 'stopping' | 'failed' | 'idle';
    problem?: string;
};
const jobs = new Map<string, Task>();
const queries = new Map<string, Promise<z.infer<typeof status>>>();
async function invoke(
    home: string,
    action: 'status' | Exclude<z.infer<typeof command>['action'], 'configure'>,
    device?: 'cpu' | 'vulkan'
) {
    const { uid, homedir } = userInfo();
    if (process.platform !== 'linux' || uid <= 0) throw Error('Unsupported host');
    const { stdout } = await run(
        '/usr/bin/python3',
        ['-I', '-B', manager, action, home, ...(device ? [device] : [])],
        {
            env: { HOME: homedir, PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: `/run/user/${uid}` },
            timeout: action === 'install' ? 3600000 : action === 'status' ? 7000 : 150000,
            killSignal: 'SIGKILL',
            maxBuffer: 8192
        }
    );
    if (action !== 'status') return;
    const parsed = status.parse(JSON.parse(stdout));
    return {
        ...parsed,
        problem:
            parsed.problem === 'interrupted'
                ? 'interrupted'
                : parsed.problem === 'low-disk'
                  ? 'disk'
                  : parsed.problem === 'low-memory'
                    ? 'memory'
                    : parsed.problem === 'unsupported' && parsed.backend === 'vulkan'
                      ? 'vulkan'
                      : parsed.problem
                        ? 'unavailable'
                        : undefined
    };
}
async function inspect(home: string) {
    const pending = queries.get(home);
    if (pending) return pending;
    const result = invoke(home, 'status')
        .then((x) => x ?? fallback)
        .catch(() => fallback)
        .finally(() => queries.delete(home));
    queries.set(home, result);
    return result;
}
async function perform(
    home: string,
    task: Task,
    input: Exclude<z.infer<typeof command>, { action: 'configure' }>
) {
    try {
        if (input.action === 'install') {
            await invoke(home, 'install', input.backend);
            task.stage = 'starting';
            await invoke(home, 'enable', input.backend);
        } else
            await invoke(home, input.action, input.action === 'enable' ? input.backend : undefined);
        if (task.stage === 'starting') {
            for (let i = 0; i < 90; i++) {
                if ((await probeEngine(home, new AbortController().signal)).ready) {
                    task.stage = 'idle';
                    return;
                }
                await delay(1000);
            }
            throw Error('Not ready');
        }
        task.stage = 'idle';
    } catch {
        task.problem =
            task.stage === 'downloading'
                ? 'Download or verification failed. Check free space and access to Hugging Face, GitHub and PyPI, then retry.'
                : task.stage === 'starting'
                  ? 'Live did not start. Check available RAM and the user service, or try CPU.'
                  : 'Could not stop the managed service. Check the user service on the host.';
        task.stage = 'failed';
    }
}

/** Only an authenticated owner device can request a closed operation. No arbitrary URL,
 * command, model, path or service arguments. Download continues if the app sleeps. */
export async function liveSetup(
    root: string,
    method: string,
    body: unknown,
    signal: AbortSignal,
    busy = false
) {
    const home = resolve(root);
    if (method !== 'POST' && method !== 'GET') throw new GatewayError(405, 'Method not allowed');
    if (method === 'POST') {
        const input = command.safeParse(body);
        if (!input.success) throw new GatewayError(400, 'Check Live setup options');
        signal.throwIfAborted();
        const previous = jobs.get(home);
        if (previous && !['idle', 'failed'].includes(previous.stage))
            throw new GatewayError(409, 'Live setup is already running');
        if (input.data.action === 'configure')
            saveLiveSettings(home, { language: input.data.language, pauseMs: input.data.pauseMs });
        else {
            if (busy) throw new GatewayError(409, 'Stop live audio before changing the service');
            const task: Task = {
                stage:
                    input.data.action === 'install'
                        ? 'downloading'
                        : ['stop', 'disable'].includes(input.data.action)
                          ? 'stopping'
                          : 'starting'
            };
            jobs.set(home, task);
            void perform(home, task, input.data);
        }
    }
    const [info, engine] = await Promise.all([inspect(home), probeEngine(home, signal)]);
    const task = jobs.get(home) ?? {
        stage: info.stage ?? (info.problem === 'interrupted' ? 'failed' : 'idle')
    };
    let bytes = { received: 0, total: 0 };
    if (task.stage === 'downloading') {
        try {
            bytes = progress.parse(
                JSON.parse(readFileSync(join(home, 'voice', 'live-progress.json'), 'utf8'))
            );
        } catch {
            /* The installer has not published progress yet. */
        }
    }
    return { ...info, ...bytes, ...liveSettings(home), ...task, ready: engine.ready };
}

export async function liveCli(home: string, args: string[]): Promise<number> {
    const [action = 'status', ...options] = args;
    const signal = new AbortController().signal;
    if (action === 'status' && options.length === 0) {
        console.log(JSON.stringify(await liveSetup(home, 'GET', undefined, signal)));
        return 0;
    }
    if (action === 'configure' && options.length === 2 && /^\d{3,4}$/.test(options[1])) {
        const value = liveOptions.parse({ language: options[0], pauseMs: Number(options[1]) });
        saveLiveSettings(home, value);
        console.log('Live recognition settings saved for the next session.');
        return 0;
    }
    const consent = options[0] === '--yes';
    const mode = backend.safeParse(options[1] ?? 'cpu');
    if (
        (action === 'install' || action === 'enable') &&
        consent &&
        mode.success &&
        options.length <= 2
    ) {
        if (action === 'install') await invoke(home, 'install', mode.data);
        await invoke(home, 'enable', mode.data);
    } else if (basic.safeParse(action).success && !options.length)
        await invoke(home, basic.parse(action));
    else
        throw Error(
            'Use tars voice realtime status | install --yes [cpu|vulkan] | enable --yes [cpu|vulkan] | configure auto|en|es 480-1500 | start | stop | restart | disable. Install downloads local models and enables Live.'
        );
    console.log('Service command accepted. Check readiness with tars voice realtime status.');
    return 0;
}

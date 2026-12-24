import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readSync,
    renameSync,
    statSync,
    unlinkSync,
    writeFileSync
} from 'node:fs';
import { resolve, sep } from 'node:path';
import { z } from 'zod';
import { GatewayError } from '../gateway/gateway-types.js';

const preset = z.enum(['Fast', 'Balanced', 'Thoughtful']);
const tool = z.enum(['capabilities', 'calendar', 'workers', 'skills', 'memory', 'mail_headers']);
const settingsSchema = z.strictObject({
    preset: z.enum([...preset.options, 'Custom']),
    instructions: z.string().max(800),
    temperature: z.number().min(0).max(1.2),
    toolTemperature: z.number().min(0).max(1),
    topP: z.number().min(0.1).max(1),
    topK: z.number().int().min(1).max(100),
    thinking: z.enum(['off', 'adaptive', 'on']),
    context: z.literal([4096, 8192, 16384, 32768]),
    history: z.enum(['recent', 'summary', 'hybrid']),
    maxTokens: z.number().int().min(40).max(512),
    tools: z
        .array(tool)
        .max(tool.options.length)
        .refine((list) => new Set(list).size === list.length),
    automatic: z.boolean(),
    /** Voice uses the main model unless this is `off`. The other names are from older versions. */
    core: z.enum(['off', 'adaptive', 'frequent', 'first']),
    endpoint: z.enum(['fixed', 'adaptive'])
});
export type Intelligence = z.infer<typeof settingsSchema>;
const scenarioSchema = z.enum([
    'capabilities',
    'calendar',
    'followup',
    'correction',
    'refusal',
    'chat'
]);
export type Scenario = z.infer<typeof scenarioSchema>;
export type Evaluation = {
    cases: number;
    correct: number;
    unsafe: number;
    p95Ms: number;
    summary: string;
};
const testResult = z.strictObject({
    decision: z.string().min(1).max(160),
    expected: z.string().min(1).max(160),
    passed: z.boolean(),
    elapsedMs: z.number().nonnegative()
});
type Test = (
    settings: Intelligence,
    scenario: Scenario,
    signal: AbortSignal
) => Promise<z.infer<typeof testResult>>;

const balanced: Intelligence = {
    preset: 'Balanced',
    instructions: '',
    temperature: 0.4,
    toolTemperature: 0,
    topP: 0.9,
    topK: 40,
    thinking: 'off',
    context: 4096,
    history: 'recent',
    maxTokens: 120,
    tools: tool.options,
    automatic: true,
    core: 'adaptive',
    endpoint: 'fixed'
};
const presets: Record<z.infer<typeof preset>, Intelligence> = {
    Fast: {
        ...balanced,
        preset: 'Fast',
        temperature: 0.4,
        topP: 0.9,
        topK: 40,
        maxTokens: 80,
        core: 'off'
    },
    Balanced: balanced,
    Thoughtful: {
        ...balanced,
        preset: 'Thoughtful',
        temperature: 0.5,
        context: 16384,
        history: 'hybrid',
        thinking: 'adaptive',
        maxTokens: 240,
        endpoint: 'adaptive'
    }
};
const defaultRevision = 'default';
const previousLimit = 10;
const snapshot = z.strictObject({
    revision: z.union([z.literal(defaultRevision), z.uuidv4()]),
    at: z.number().int().nonnegative(),
    settings: settingsSchema
});
const storeSchema = z
    .strictObject({
        version: z.literal(1),
        current: snapshot,
        previous: z.array(snapshot).max(previousLimit)
    })
    .refine(({ current, previous }) => {
        const revisions = [current.revision, ...previous.map(({ revision }) => revision)];
        return new Set(revisions).size === revisions.length;
    });
type Store = z.infer<typeof storeSchema>;
const initial = (): Store => ({
    version: 1,
    current: { revision: defaultRevision, at: 0, settings: settingsSchema.parse(balanced) },
    previous: []
});
const revisionId = z.string().min(1).max(128);
const request = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('save'), revision: revisionId, settings: settingsSchema }),
    z.strictObject({ action: z.literal('restore'), revision: revisionId, target: revisionId }),
    z.strictObject({
        action: z.literal('test'),
        settings: settingsSchema,
        scenario: scenarioSchema
    })
]);
type Mutation = Exclude<z.infer<typeof request>, { action: 'test' }>;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileName = 'versions.secret.json';
const temporaryName = '.versions.secret.tmp';
const fileLimit = 64 * 1024;
const stdinLimit = 8 * 1024;
const unavailable = () => new GatewayError(503, 'Live Intelligence settings are unavailable.');
const invalid = () => new GatewayError(400, 'Check Live Intelligence options.');
const descriptorPath = (fd: number) => `/proc/self/fd/${fd}`;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

function directory(path: string, create: boolean, parent: number): number {
    try {
        return openSync(path, directoryFlags);
    } catch (error) {
        if (!create || errorCode(error) !== 'ENOENT') throw error;
    }
    try {
        mkdirSync(path, { mode: 0o700 });
    } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
    }
    fsyncSync(parent);
    return openSync(path, directoryFlags);
}

function inStore<T>(home: string, create: boolean, run: (fd: number) => T): T | undefined {
    // Live runs on Linux. Walk with pinned descriptors so even a changed ancestor cannot
    // redirect a read or atomic replacement. `voice` is excluded from portable Tars exports.
    if (process.platform !== 'linux') {
        if (!create) return;
        throw unavailable();
    }
    const ancestors = resolve(home).split(sep).filter(Boolean);
    let fd: number | undefined;
    try {
        fd = openSync('/', directoryFlags);
        // Missing procfs is a host error, not an empty settings store.
        if (!statSync(descriptorPath(fd), { throwIfNoEntry: false })?.isDirectory())
            throw unavailable();
        const segments = [...ancestors, 'voice', 'intelligence'];
        for (const [index, segment] of segments.entries()) {
            const next = directory(`${descriptorPath(fd)}/${segment}`, create, fd);
            closeSync(fd);
            fd = next;
            if (index >= ancestors.length - 1) {
                const info = fstatSync(fd);
                const forbidden = index === segments.length - 1 ? 0o077 : 0o002;
                if (info.uid !== process.getuid?.() || (info.mode & forbidden) !== 0)
                    throw unavailable();
            }
        }
    } catch (error) {
        if (fd !== undefined) closeSync(fd);
        if (!create && errorCode(error) === 'ENOENT') return;
        throw unavailable();
    }
    try {
        return run(fd);
    } catch (error) {
        if (error instanceof GatewayError) throw error;
        throw unavailable();
    } finally {
        closeSync(fd);
    }
}

function readStore(fd: number): Store {
    let file: number;
    try {
        file = openSync(
            `${descriptorPath(fd)}/${fileName}`,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        );
    } catch (error) {
        if (errorCode(error) === 'ENOENT') return initial();
        throw error;
    }
    try {
        const info = fstatSync(file);
        if (
            !info.isFile() ||
            info.uid !== process.getuid?.() ||
            (info.mode & 0o077) !== 0 ||
            info.nlink > 1 ||
            info.size > fileLimit
        )
            throw unavailable();
        const bytes = Buffer.alloc(fileLimit + 1);
        let size = 0;
        while (size < bytes.length) {
            const count = readSync(file, bytes, size, bytes.length - size, null);
            if (!count) break;
            size += count;
        }
        if (size > fileLimit) throw unavailable();
        return storeSchema.parse(
            JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)))
        );
    } finally {
        closeSync(file);
    }
}

function currentStore(home: string): Store {
    return inStore(home, false, readStore) ?? initial();
}

function replaceStore(fd: number, value: Store) {
    const parent = descriptorPath(fd);
    const temporary = `${parent}/${temporaryName}`;
    const removeTemporary = () => {
        try {
            unlinkSync(temporary);
        } catch (error) {
            if (errorCode(error) !== 'ENOENT') throw error;
        }
    };
    // A crashed writer can leave at most one owner-only staging file. Never read it.
    removeTemporary();
    const file = openSync(temporary, 'wx', 0o600);
    try {
        try {
            const content = JSON.stringify(value);
            if (Buffer.byteLength(content) > fileLimit) throw unavailable();
            writeFileSync(file, content);
            fsyncSync(file);
        } finally {
            closeSync(file);
        }
        renameSync(temporary, `${parent}/${fileName}`);
        fsyncSync(fd);
    } catch (error) {
        removeTemporary();
        throw error;
    }
}

function mutate(home: string, input: Mutation): Store {
    // Linux flock is attached to the inherited open file description. It remains held by
    // Node after flock exits and is released automatically on close or process death.
    const result = inStore(home, true, (fd) => {
        const lock = spawnSync('/usr/bin/flock', ['-n', '-E', '73', '3'], {
            stdio: ['ignore', 'ignore', 'ignore', fd],
            timeout: 2000,
            killSignal: 'SIGKILL'
        });
        if (lock.status === 73)
            throw new GatewayError(409, 'Live Intelligence settings are busy. Refresh and retry.');
        if (lock.status !== 0) throw unavailable();
        const { current, previous } = readStore(fd);
        if (current.revision !== input.revision)
            throw new GatewayError(409, 'Live Intelligence settings changed. Refresh and retry.');
        const settings =
            input.action === 'save'
                ? input.settings
                : previous.find(({ revision }) => revision === input.target)?.settings;
        if (!settings) throw new GatewayError(404, 'Live Intelligence version not found.');
        const next: Store = {
            version: 1,
            current: { settings, revision: randomUUID(), at: Date.now() },
            previous: [current, ...previous].slice(0, previousLimit)
        };
        replaceStore(fd, next);
        return next;
    });
    if (!result) throw unavailable();
    return result;
}

function view({ current, previous }: Store, evaluation?: Evaluation) {
    return {
        revision: current.revision,
        settings: current.settings,
        presets: structuredClone(presets),
        versions: previous.map(({ revision, at }) => ({ revision, at })),
        ...(evaluation ? { evaluation } : {})
    };
}

export function intelligence(home: string): Intelligence {
    return currentStore(home).current.settings;
}

async function runTest(
    test: Test,
    settings: Intelligence,
    scenario: Scenario,
    signal: AbortSignal
) {
    try {
        const result = await test(settings, scenario, signal);
        signal.throwIfAborted();
        return testResult.parse(result);
    } catch {
        signal.throwIfAborted();
        throw new GatewayError(503, 'Live Intelligence test unavailable.');
    }
}

/** The gateway admits only authenticated owner devices in personal mode to this handler. */
export async function intelligenceRequest(
    home: string,
    method: string,
    body: unknown,
    signal: AbortSignal,
    test: Test,
    evaluation?: Evaluation
) {
    if (method !== 'GET' && method !== 'POST') throw new GatewayError(405, 'Method not allowed');
    signal.throwIfAborted();
    if (method === 'GET') {
        if (body !== undefined) throw invalid();
        return view(currentStore(home), evaluation);
    }
    const input = request.safeParse(body);
    if (!input.success) throw invalid();
    if (input.data.action === 'test')
        return runTest(test, input.data.settings, input.data.scenario, signal);
    return view(mutate(home, input.data), evaluation);
}

async function stdinSettings(): Promise<unknown> {
    if (process.stdin.isTTY) throw invalid();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
        for await (const chunk of process.stdin) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            size += bytes.length;
            if (size > stdinLimit) throw invalid();
            chunks.push(bytes);
        }
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
        throw invalid();
    }
}

export async function intelligenceCli(
    home: string,
    args: string[],
    test: Test,
    evaluation?: Evaluation
): Promise<number> {
    const [action = 'status', value] = args;
    if (action === 'status' && args.length <= 1) {
        const { revision, settings, versions } = view(currentStore(home));
        const { instructions: _instructions, ...publicSettings } = settings;
        console.log(JSON.stringify({ revision, settings: publicSettings, versions, evaluation }));
        return 0;
    }
    if (args.length === 2) {
        const signal = new AbortController().signal;
        if (action === 'config' && revisionId.safeParse(value).success) {
            await intelligenceRequest(
                home,
                'POST',
                { action: 'save', revision: value, settings: await stdinSettings() },
                signal,
                test
            );
            console.log('Live Intelligence settings saved.');
            return 0;
        }
        if (action === 'preset') {
            const name = preset.safeParse(value);
            if (name.success) {
                const { revision, settings } = currentStore(home).current;
                const { tools, automatic, instructions, core } = settings;
                mutate(home, {
                    action: 'save',
                    revision,
                    settings: {
                        ...presets[name.data],
                        tools,
                        automatic,
                        instructions,
                        ...(core === 'off' ? { core } : {})
                    }
                });
                console.log('Live Intelligence preset applied.');
                return 0;
            }
        }
        if (action === 'test') {
            const scenario = scenarioSchema.safeParse(value);
            if (scenario.success) {
                const result = await runTest(test, intelligence(home), scenario.data, signal);
                console.log(JSON.stringify(result));
                return result.passed ? 0 : 1;
            }
        }
        if (action === 'restore' && revisionId.safeParse(value).success) {
            const { revision } = currentStore(home).current;
            mutate(home, { action, revision, target: value });
            console.log('Live Intelligence version restored.');
            return 0;
        }
    }
    throw new GatewayError(
        400,
        'Use tars voice intelligence status | config <revision> (settings JSON on stdin) | preset Fast|Balanced|Thoughtful | test <scenario> | restore <revision>.'
    );
}

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { type Config } from '../config/config.js';
import type { ExtensionStatus } from '../harness/mcp-bridge.js';
import { isReviewedTool, POLICY, type Effect, type Verdict } from '../harness/policy.js';
import { TarsEngine } from '../harness/tars-engine.js';
import { MemoryBridge } from '../memory/ledger-bridge.js';
import { equipEngine, isManagedBundledExtension } from '../supervisor/bootstrap.js';
import { TaskFileStore } from '../supervisor/task-file-store.js';
import { BrokerClient } from '../workers/broker-client.js';

/** Losing one of these on any surface is a regression, whatever the cause. */
const REQUIRED_TOOLS = [
    'bash',
    'read',
    'write',
    'edit',
    'web_search',
    'web_fetch',
    'manage_tasks',
    'manage_workers',
    'manage_tars',
    'send_notification',
    'companion_settings',
    'upcoming_calendar',
    'read_mail_headers',
    'read_inbox_headers'
];

export interface SurfaceAccess {
    readonly surfaces: string;
    readonly access: Readonly<Record<Effect, Verdict>>;
}

export interface CapabilityReport {
    readonly surfaces: readonly SurfaceAccess[];
    readonly tools: readonly string[];
    readonly extensions: readonly ExtensionStatus[];
    readonly skills: readonly string[];
    /** Not in the reviewed list, so a spoken request asks for an OK before it runs. */
    readonly unreviewed: readonly string[];
    readonly tasks: { readonly enabled: number; readonly failing: number };
    /** Facts about the owner, and how many of them every conversation starts with. */
    readonly memory: { readonly remembered: number; readonly inPrompt: number } | null;
    readonly problems: readonly string[];
}

/** Skill folders the model never hears about, for example because their header is not valid. */
function skillsNotLoaded(homeDir: string, loaded: number): number {
    const directory = path.join(homeDir, 'skills');
    if (!fs.existsSync(directory)) return 0;
    const present = fs
        .readdirSync(directory)
        .filter((name) => fs.existsSync(path.join(directory, name, 'SKILL.md'))).length;
    return Math.max(0, present - loaded);
}

const BUNDLED = fileURLToPath(new URL('../../extensions', import.meta.url));

/** Bundled extensions run from a copy in the TARS home. An old copy keeps the tools it had. */
function outdatedExtensions(homeDir: string): string[] {
    const read = (file: string) => {
        try {
            return fs.readFileSync(file, 'utf8');
        } catch {
            return undefined;
        }
    };
    return ['memory', 'search', 'tasks'].flatMap((name) => {
        const source = path.join(BUNDLED, name);
        const copy = path.join(homeDir, 'extensions', `tars-${name}`);
        if (!isManagedBundledExtension(copy, `tars-${name}`)) return [];
        const files = fs
            .readdirSync(path.join(source, 'src'))
            .filter((file) => !file.includes('.test.'))
            .map((file) => path.join('src', file));
        return [...files, 'package-lock.json', 'tars-extension.json'].some(
            (file) => read(path.join(source, file)) !== read(path.join(copy, file))
        )
            ? [`tars-${name}`]
            : [];
    });
}

/**
 * Builds the engine exactly as the supervisor does and lists what it gives the model. It starts
 * the extensions, runs no tool, asks no model and changes nothing.
 */
export async function inspectCapabilities(
    config: Config,
    engine = new TarsEngine(config)
): Promise<CapabilityReport> {
    equipEngine(engine, config);
    // Listed, never called: this process has no channel and no worker broker.
    engine.setChannelManager({ notify: () => Promise.reject(new Error('Not running')) });
    engine.setWorkerClient(
        new BrokerClient(path.join(config.homeDir, 'run', 'workers', 'broker.sock'))
    );
    try {
        const { tools, extensionTools, extensions, skills } = await engine.capabilities();
        const all = [...new Set([...tools, ...extensionTools])].sort();
        const tasks = (await new TaskFileStore(config.taskFilePath).loadTasks()).filter(
            ({ enabled }) => enabled
        );
        const failing = tasks.filter(({ failedCount }) => failedCount > 0).length;
        const missing = REQUIRED_TOOLS.filter((name) => !all.includes(name));
        if (!all.includes('memory') && !all.includes('manage_facts')) missing.push('memory');
        const silent = extensions.filter((extension) => !extension.tools.length);
        const unloaded = skillsNotLoaded(config.homeDir, skills.length);
        const memory = MemoryBridge.open(config.homeDir).inspectProfile();
        return {
            surfaces: [
                { surfaces: 'Discord, app Chat, terminal, relay', access: POLICY.owner },
                { surfaces: 'Voice', access: POLICY.spoken },
                { surfaces: 'Scheduled tasks, Pulse', access: POLICY.automation },
                { surfaces: 'Private chat, Discord servers', access: POLICY.guest }
            ],
            tools: all,
            extensions,
            skills: [...skills].sort(),
            unreviewed: all.filter((name) => !isReviewedTool(name)),
            tasks: { enabled: tasks.length, failing },
            memory,
            problems: [
                ...missing.map((name) => `Missing tool: ${name}.`),
                ...silent.map(
                    ({ extension }) =>
                        `Extension ${extension} is on but gave no tools. Run "tars logs".`
                ),
                ...outdatedExtensions(config.homeDir).map(
                    (name) =>
                        `Extension ${name} is older than this release. Run "tars refresh --extensions-only".`
                ),
                ...(unloaded
                    ? [`${unloaded} skill folder(s) did not load. Check their SKILL.md header.`]
                    : []),
                ...(memory?.remembered && !memory.inPrompt
                    ? [
                          `TARS remembers ${memory.remembered} fact(s) but starts every conversation without them.`
                      ]
                    : []),
                ...(failing ? [`${failing} enabled task(s) failed on their last run.`] : [])
            ]
        };
    } finally {
        await engine.shutdown();
    }
}

#!/usr/bin/env node
import './suppress-warnings.js';
import { Command } from 'commander';
import { setup } from './commands/setup.js';
import { registerCompanion } from './commands/companion.js';
import { getTarsHome } from '../utils/paths.js';
import { start } from './commands/start.js';
import { stop } from './commands/stop.js';
import { restart } from './commands/restart.js';
import { update } from './commands/update.js';
import { status } from './commands/status.js';
import { logs } from './commands/logs.js';
import { discord } from './commands/discord.js';
import { secret } from './commands/secret.js';
import { quota } from './commands/quota.js';
import { uninstall } from './commands/uninstall.js';
import { extensions } from './commands/extensions.js';
import { doctor } from './commands/doctor.js';
import { repair } from './commands/repair.js';

import { versionString } from '../utils/version.js';

const program = new Command();
registerCompanion(program);

program.name('tars').description('Your Personal AI Assistant').version(versionString);

program
    .command('setup')
    .description('Interactive onboarding wizard to configure your assistant')
    .action(setup);

program
    .command('start')
    .description('Start the assistant supervisor in the background')
    .option('--name <name>', 'Instance name')
    .option('--role <role>', 'Instance role')
    .action(start);

program.command('stop').description('Stop the assistant supervisor').action(stop);

program
    .command('voice [args...]')
    .description(
        'Manage local speech: status, setup [--yes], start, stop, restart, test, studio, realtime'
    )
    .allowUnknownOption()
    .action(async (args: string[]) => {
        if (args[0] === 'realtime') {
            const setup = args[1] === 'install' && args[2] === '--yes' && args.length === 3;
            const service =
                (args.length === 3 && args[1] === 'enable' && args[2] === '--yes') ||
                (args.length === 2 && ['start', 'stop', 'restart', 'disable'].includes(args[1]));
            if (!setup && !service && (args.length !== 2 || !['run', 'status'].includes(args[1])))
                throw Error(
                    'Use tars voice realtime status | install --yes | run | enable --yes | start | stop | restart | disable. Install downloads ~10 GiB of third-party code and weights and compiles local GPU software.'
                );
            const home = getTarsHome();
            if (args[1] === 'status') {
                const { probeEngine } = await import('../realtime/engine.js');
                console.log(JSON.stringify(await probeEngine(home, AbortSignal.timeout(3000))));
                return;
            }
            const { spawn } = await import('node:child_process');
            const { fileURLToPath } = await import('node:url');
            const { userInfo } = await import('node:os');
            const script = fileURLToPath(
                new URL(
                    setup
                        ? '../../services/voice/haru_install.py'
                        : service
                          ? '../../services/voice/haru_service.py'
                          : '../../services/voice/haru.py',
                    import.meta.url
                )
            );
            const child = spawn(
                '/usr/bin/python3',
                ['-I', '-B', script, ...(setup ? ['--yes'] : [service ? args[1] : 'run', home])],
                {
                    stdio: ['ignore', 'inherit', 'inherit'],
                    env: {
                        HOME: userInfo().homedir,
                        PATH: '/usr/bin:/bin',
                        ...(service ? { XDG_RUNTIME_DIR: '/run/user/' + userInfo().uid } : {})
                    }
                }
            );
            process.exitCode = await new Promise<number>((resolve, reject) => {
                child.once('error', reject);
                child.once('exit', (code) => resolve(code ?? 1));
            });
            return;
        }
        if (args[0] === 'studio') {
            const { runStudioCli } = await import('../voice/studio.js');
            process.exitCode = await runStudioCli(getTarsHome(), args.slice(1));
            return;
        }
        const { runVoiceCli } = await import('../voice/management.js');
        process.exitCode = await runVoiceCli(getTarsHome(), args);
    });

program
    .command('connect [args...]')
    .description('Manage read-only Google and Microsoft connections')
    .action(async (args: string[]) => {
        const { runConnectorCli } = await import('../connectors/cli.js');
        process.exitCode = await runConnectorCli(getTarsHome(), args);
    });

program
    .command('chat')
    .description('Start an interactive terminal chat session')
    .option('--no-discord', 'Disable Discord channel in chat mode')
    .action(async (options) => {
        const { chat } = await import('./commands/chat.js');
        return chat(options);
    });

program
    .command('relay')
    .description(
        'Message Tars for the owner from an agent lane: hello, send, status, replies, wait, context, history, cancel (prints one JSON line)'
    )
    .argument('[args...]', 'Operation and its flags')
    .helpOption(false)
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async (args: string[]) => {
        const { relay } = await import('./commands/relay.js');
        process.exitCode = await relay(args);
    });

program
    .command('restart')
    .description('Restart active assistant processes without installing updates')
    .action(async () => {
        if (!(await restart())) process.exitCode = 1;
    });

program
    .command('update')
    .description('Force check and install the latest version of Tars')
    .action(async () => {
        if (!(await update())) process.exitCode = 1;
    });

program
    .command('refresh')
    .description('Rebuild dashboard and extensions from the installed package')
    .option('--dashboard-only', 'Only refresh the dashboard')
    .option('--extensions-only', 'Only refresh extensions')
    .action(async (options) => {
        const { refresh } = await import('./commands/refresh.js');
        const refreshed = await refresh({
            dashboard: !options.extensionsOnly,
            extensions: !options.dashboardOnly
        });
        if (!refreshed) process.exitCode = 1;
    });

program
    .command('extensions')
    .description('Audit or migrate custom MCP extension security policies')
    .argument('<action>', 'Action to perform (audit or migrate)')
    .action(async (action: unknown) => {
        if (!(await extensions(action))) process.exitCode = 1;
    });

program
    .command('doctor')
    .description('Run read-only health, security, task, extension, and brain diagnostics')
    .option('--json', 'Print a machine-readable report')
    .action(async (options: { json?: boolean }) => {
        if (!(await doctor(options))) process.exitCode = 1;
    });

program
    .command('repair')
    .description('Plan or apply registered safe repairs')
    .argument('<action>', 'Action to perform (plan or apply)')
    .argument('[repairIds...]', 'Optional repair IDs; defaults to all current safe repairs')
    .option('--json', 'Print machine-readable output')
    .option('--yes', 'Confirm application of the repair plan')
    .action(
        async (
            action: unknown,
            repairIds: string[],
            options: { json?: boolean; yes?: boolean }
        ) => {
            if (!(await repair(action, repairIds, options))) process.exitCode = 1;
        }
    );

program
    .command('status')
    .description('Check the status of the assistant supervisor')
    .action(status);

program.command('quota').description('Check current model rate limits and quotas').action(quota);

program
    .command('export')
    .description('Export your brain (memories, tasks, extensions)')
    .option('-o, --output <path>', 'Output path for the archive')
    .option('--include-secrets', 'Include credentials and secrets in the archive')
    .action(async (options) => {
        const { exportBrain } = await import('./commands/export.js');
        await exportBrain(options);
    });

program
    .command('import')
    .description('Import a brain from an archive')
    .argument('<path>', 'Path to the brain archive (.tar.gz)')
    .action(async (path) => {
        const { importBrain } = await import('./commands/import.js');
        await importBrain(path);
    });

program
    .command('logs')
    .description('View real-time logs from the assistant supervisor')
    .action(logs);

program
    .command('discord')
    .description('View instructions for Discord bot setup and invitation')
    .action(discord);

program
    .command('model')
    .description('Choose the provider, sign in, and pick a discovered model and thinking level')
    .option('--provider <id>', 'Provider id (for example openai-codex, anthropic, local)')
    .option('--model <id>', 'Model id; requires --provider')
    .option('--thinking <level>', 'Thinking level (off, minimal, low, medium, high, xhigh, max)')
    .action(async (options: { provider?: string; model?: string; thinking?: string }) => {
        const { model } = await import('./commands/model.js');
        if (!(await model(options))) process.exitCode = 1;
    });

program
    .command('auth')
    .description('Manage model provider authentication (OAuth or API-key login, logout, status)')
    .argument('<action>', 'Action to perform (login, logout, status)')
    .argument('[provider]', 'Provider id (for example openai-codex, anthropic, github-copilot)')
    .option('--api-key', 'Store an API key instead of signing in with OAuth')
    .action(async (action: string, provider: string | undefined, options: { apiKey?: boolean }) => {
        const { auth } = await import('./commands/auth.js');
        if (!(await auth(action, provider, options))) process.exitCode = 1;
    });

program
    .command('secret')
    .description('Manage secure environment variables for extensions')
    .argument('<action>', 'Action to perform (set, list, remove)')
    .argument('[key]', 'Secret key')
    .argument('[value]', 'Secret value for set (stdin is safer for automation)')
    .action(secret);

program
    .command('memory')
    .description('Search or sync your brain knowledge')
    .argument('<action>', 'Action to perform (search, sync)')
    .argument('[query...]', 'Search query')
    .action(async (action, queryArgs) => {
        const { memory } = await import('./commands/memory.js');
        return memory(action, ...queryArgs);
    });

program
    .command('uninstall')
    .description('Uninstall the assistant and remove all data')
    .action(async () => {
        await uninstall();
    });

program.parseAsync().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Tars command failed: ${message}`);
    process.exitCode = 1;
});

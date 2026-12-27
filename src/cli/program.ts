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

/** Every command. The guide's reference page is made from it. */
export const program = new Command();

program.name('tars').description('Your personal assistant').version(versionString);

program
    .command('setup')
    .description('Choose a model and set the basics, step by step')
    .action(setup);

program
    .command('start')
    .description('Start TARS in the background')
    .option('--name <name>', 'Name of the process')
    .option('--role <role>', 'Short note about what this copy is for')
    .action(start);

program.command('stop').description('Stop TARS').action(stop);

registerCompanion(program);

program
    .command('voice [args...]')
    .description('Install and manage local speech')
    .allowUnknownOption()
    .action(async (args: string[]) => {
        if (args[0] === 'intelligence') {
            const { intelligenceCli } = await import('../realtime/intelligence.js');
            const { testPlanner, evaluation } = await import('../companion/live-planner.js');
            const home = getTarsHome();
            process.exitCode = await intelligenceCli(
                home,
                args.slice(1),
                testPlanner(home),
                evaluation
            ).catch(() => {
                console.error(
                    'Could not manage Live intelligence. Check settings and service status.'
                );
                return 1;
            });
            return;
        }
        if (args[0] === 'realtime') {
            const { liveCli } = await import('../realtime/management.js');
            process.exitCode = await liveCli(getTarsHome(), args.slice(1)).catch(() => {
                console.error(
                    'Live voice command failed. Check host support and use tars voice realtime status | install --yes [cpu|vulkan] | enable --yes [cpu|vulkan] | configure auto|en|es 480-1500 | start | stop | restart | disable.'
                );
                return 1;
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
    .description('Connect Google or Microsoft to read your calendar and mail headers')
    .action(async (args: string[]) => {
        const { runConnectorCli } = await import('../connectors/cli.js');
        process.exitCode = await runConnectorCli(getTarsHome(), args);
    });

program
    .command('chat')
    .description('Talk to TARS in this terminal')
    .option('--no-discord', 'Leave Discord off while you chat')
    .action(async (options) => {
        const { chat } = await import('./commands/chat.js');
        return chat(options);
    });

program
    .command('relay')
    .description('Send TARS a task or a note from another agent (prints one JSON line)')
    .argument('[args...]')
    .helpOption(false)
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async (args: string[]) => {
        const { relay } = await import('./commands/relay.js');
        process.exitCode = await relay(args);
    });

program
    .command('restart')
    .description('Restart TARS without an update')
    .action(async () => {
        if (!(await restart())) process.exitCode = 1;
    });

program
    .command('update')
    .description('Install the newest version, and restart TARS if it runs')
    .action(async () => {
        if (!(await update())) process.exitCode = 1;
    });

program
    .command('refresh')
    .description('Set up the included extensions and dashboard again')
    .option('--dashboard-only', 'Only the dashboard')
    .option('--extensions-only', 'Only the extensions')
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
    .description('Check which variables your extensions may read, or fix old entries')
    .argument('<action>', 'audit or migrate')
    .action(async (action: unknown) => {
        if (!(await extensions(action))) process.exitCode = 1;
    });

program
    .command('doctor')
    .description('Check the files, extensions, schedule and logs of this machine. Changes nothing')
    .option('--json', 'Print JSON')
    .option(
        '--capabilities',
        'List every tool, and what typing, voice and scheduled work may do with it'
    )
    .action(async (options: { json?: boolean; capabilities?: boolean }) => {
        if (!(await doctor(options))) process.exitCode = 1;
    });

program
    .command('repair')
    .description('Show or apply the safe repairs that doctor knows')
    .argument('<action>', 'plan or apply')
    .argument('[repairIds...]', 'Repairs to apply; all of them if you name none')
    .option('--json', 'Print JSON')
    .option('--yes', 'Apply without asking')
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
    .description('Show whether TARS runs, and how much context it uses')
    .action(status);

program.command('quota').description('Show how much of your model limits is used').action(quota);

program
    .command('export')
    .description(
        'Save memory, schedule, skills and extensions to one file, without sign-ins or the chat history of the app'
    )
    .option('-o, --output <path>', 'Where to write the file')
    .option('--include-secrets', 'Add sign-ins and secrets. Keep that file safe')
    .action(async (options) => {
        const { exportBrain } = await import('./commands/export.js');
        await exportBrain(options);
    });

program
    .command('import')
    .description('Restore an exported file')
    .argument('<path>', 'The exported .tar.gz file')
    .action(async (path) => {
        const { importBrain } = await import('./commands/import.js');
        await importBrain(path);
    });

program.command('logs').description('Follow the logs').action(logs);

program
    .command('discord')
    .description('Show how to create and invite your Discord bot')
    .action(discord);

program
    .command('model')
    .description('Sign in to a provider and choose the model and its thinking level')
    .option('--provider <id>', 'Provider, for example anthropic or local')
    .option('--model <id>', 'Model. Needs --provider')
    .option('--thinking <level>', 'off, minimal, low, medium, high, xhigh or max')
    .action(async (options: { provider?: string; model?: string; thinking?: string }) => {
        const { model } = await import('./commands/model.js');
        if (!(await model(options))) process.exitCode = 1;
    });

program
    .command('auth')
    .description('Sign in to a model provider, sign out, or list sign-ins')
    .argument('<action>', 'login, logout or status')
    .argument('[provider]', 'Provider, for example anthropic or github-copilot')
    .option('--api-key', 'Use an API key instead of signing in')
    .action(async (action: string, provider: string | undefined, options: { apiKey?: boolean }) => {
        const { auth } = await import('./commands/auth.js');
        if (!(await auth(action, provider, options))) process.exitCode = 1;
    });

program
    .command('secret')
    .description('Store keys for extensions')
    .argument('<action>', 'set, list or remove')
    .argument('[key]', 'Name of the secret')
    .argument('[value]', 'Avoid this: it stays in your shell history. Leave it out to be asked')
    .action(secret);

program
    .command('memory')
    .description('Search older facts and notes, or index them again')
    .argument('<action>', 'search or sync')
    .argument('[query...]', 'What to look for')
    .action(async (action, queryArgs) => {
        const { memory } = await import('./commands/memory.js');
        return memory(action, ...queryArgs);
    });

program
    .command('uninstall')
    .description('Remove TARS and all its data. Asks first')
    .action(async () => {
        await uninstall();
    });

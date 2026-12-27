import chalk from 'chalk';
import inquirer from 'inquirer';
import { setTimeout as delay } from 'node:timers/promises';
import { type Command } from 'commander';
import { configure, listener } from '../../companion/preferences.js';
import { getTarsHome } from '../../utils/paths.js';
import { fitsTerminal, terminalQr } from '../terminal-qr.js';
import {
    DEFAULT_GATEWAY_PORT,
    approvePairing,
    createPairingInvite,
    declinePairing,
    getGatewayFingerprint,
    listGatewayDevices,
    listPendingPairings,
    revokeGatewayDevice
} from '../../gateway/index.js';

function heading() {
    console.log(chalk.hex('#fb923c')('\n  ◆  TARS   /   COMPANION\n'));
}

async function setup(options: { url?: string; port?: string }) {
    const home = getTarsHome();
    const previous = listener(home);
    heading();
    const { origin } = options.url
        ? { origin: options.url }
        : await inquirer.prompt<{ origin: string }>([
              {
                  type: 'input',
                  name: 'origin',
                  message: 'Private HTTPS address (including port)',
                  default: previous?.origin
              }
          ]);
    const settings = configure(home, {
        origin,
        port: Number(options.port ?? previous?.port ?? DEFAULT_GATEWAY_PORT),
        enabled: true
    });
    console.log(`  ${settings.origin} → http://127.0.0.1:${settings.port}`);
    console.log('  Use only a private reverse proxy that preserves the Host header.');
    const host = new URL(settings.origin);
    if (host.hostname.endsWith('.ts.net'))
        console.log(
            `  Tailscale Serve example: tailscale serve --bg --https=${host.port || 443} http://127.0.0.1:${settings.port}`
        );
    const { legacyMemoryWaits } = await import('../../memory/ledger-bridge.js');
    if (legacyMemoryWaits(home)) {
        console.log(
            '  This home has earlier memories. Stop Tars and run tars companion migrate to preview.'
        );
        console.log(
            '  After reviewing the preview and your backup, run tars companion migrate --apply.'
        );
    }
    console.log('  Start Tars and run tars companion pair.');
}

async function pair() {
    if (!process.stdin.isTTY || !process.stdout.isTTY)
        throw new Error('Pair from an interactive terminal on the host.');
    const home = getTarsHome();
    const settings = listener(home);
    if (!settings?.enabled) throw new Error('Run tars companion setup first.');
    const live = await fetch(`http://127.0.0.1:${settings.port}/v2/hello`, {
        signal: AbortSignal.timeout(2500),
        redirect: 'error'
    }).catch(() => null);
    if (!live?.ok || (await live.json()).fingerprint !== getGatewayFingerprint(home))
        throw new Error('No matching gateway. Check tars companion status and restart Tars.');
    const previous = new Set(listPendingPairings(home).map((p) => p.id));
    const { code, fingerprint, expiresAt } = createPairingInvite(home);
    const qr = terminalQr(JSON.stringify({ url: settings.origin, code, fingerprint }));
    heading();
    console.log(
        `  ${settings.origin}\n  Host fingerprint: ${fingerprint}\n  Code: ${chalk.hex('#fb923c').bold(code)} · single use · 2 minutes`
    );
    console.log(
        '  In TARS, scan the QR code or tap Enter code. In a browser, open the address.\n  Compare the fingerprint on your device.\n'
    );
    let shown = false;
    const show = () => {
        if (shown || !fitsTerminal(qr, process.stdout)) return;
        shown = true;
        console.log(qr.text);
    };
    show();
    if (!shown)
        console.log(
            `  To show the QR code, enlarge this window or shrink its text until it fits ${qr.rows + 1} lines and ${qr.columns} columns.`
        );
    while (Date.now() < Date.parse(expiresAt)) {
        show();
        const pending = listPendingPairings(home).find((p) => !previous.has(p.id));
        if (!pending) {
            await delay(750);
            continue;
        }
        console.log(`  Request ${pending.id} · ${pending.name}`);
        const { yes } = await inquirer.prompt<{ yes: boolean }>([
            {
                type: 'confirm',
                name: 'yes',
                // The QR code can push the first lines out of view.
                message: `Is this your device, showing the host fingerprint ${fingerprint}?`,
                default: false
            }
        ]);
        if (!yes) {
            declinePairing(home, pending.id);
            console.log('  Declined.');
            return;
        }
        approvePairing(home, pending.id);
        console.log('  Approved. Keep the device open to finish pairing.');
        return;
    }
    throw new Error('Pairing code expired. Run tars companion pair again.');
}

export function registerCompanion(program: Command) {
    program
        .command('pair')
        .description('Pair a phone or browser (alias of companion pair)')
        .action(pair);
    const group = program
        .command('companion')
        .description('Manage the private web and phone gateway');
    group
        .command('migrate')
        .description('Preview legacy memory import; print counts only')
        .option('--apply', 'Import after a successful preview. Preserve original files.')
        .action(async (options: { apply?: boolean }) => {
            const { cutoverLegacyMemory } = await import('../../memory/ledger-bridge.js');
            const { closeMemoryLedgers } = await import('../../memory/ledger.js');
            const { assertTarsHomeInactive } = await import('../../utils/pm2-processes.js');
            const { withTarsHomeMutationLease } = await import('../../utils/tars-home-lease.js');
            const home = getTarsHome();
            try {
                const result = await withTarsHomeMutationLease(
                    home,
                    'review memory cutover',
                    async () => {
                        if (options.apply)
                            await assertTarsHomeInactive(home, 'switch memory stores');
                        return cutoverLegacyMemory(home, { dryRun: !options.apply });
                    }
                );
                console.log(
                    JSON.stringify(
                        {
                            dryRun: result.dryRun,
                            batchId: result.batchId,
                            counts: result.totals,
                            status: result.status,
                            balanced: result.balanced,
                            originalsUnchanged: result.originalsUnchanged
                        },
                        null,
                        2
                    )
                );
                if (!result.balanced || !result.originalsUnchanged)
                    throw new Error('Import failed verification.');
            } finally {
                closeMemoryLedgers();
            }
        });
    group
        .command('import-history')
        .description(
            'Preview importing the active Pi session into the shared timeline (counts only)'
        )
        .option('--apply', 'Write eligible historical messages to the shared timeline')
        .option(
            '--acknowledge-private-history',
            'Consent to exposing potentially private historical chats to paired devices'
        )
        .addHelpText(
            'after',
            '\nRun on the host with Tars stopped (including foreground chat).\nOnly the active Pi session is read; messages overlapping the gateway era are excluded.\nDLP cannot guarantee that remaining text is free of private data.\nTo import after previewing: tars companion import-history --apply --acknowledge-private-history\n'
        )
        .action(async (options: { apply?: boolean; acknowledgePrivateHistory?: boolean }) => {
            if (options.apply && !options.acknowledgePrivateHistory)
                throw new Error(
                    'Historical chats may contain private data and are shared with paired devices. Preview first; applying requires --acknowledge-private-history.'
                );
            const { importActivePiHistory } = await import('../../gateway/gateway-pi-history.js');
            const report = await importActivePiHistory(
                getTarsHome(),
                options.apply ? 'apply' : 'preview'
            );
            console.log(JSON.stringify(report, null, 2));
        });
    group
        .command('setup')
        .description('Set the private HTTPS address and local listener')
        .option('--url <origin>', 'Private HTTPS origin')
        .option('--port <number>', 'Loopback port')
        .action(setup);
    group
        .command('pair')
        .description('Show a one-time QR code and approve a new device')
        .action(pair);
    group
        .command('logs')
        .description('Show local Companion and Core events, newest first (no conversation content)')
        .option('--trace <id>', 'Filter by session or turn ID')
        .option('--limit <count>', 'Rows to return (1-50000)', '200')
        .action(async (options: { trace?: string; limit: string }) => {
            const limit = Number(options.limit);
            if (!Number.isInteger(limit) || limit < 1 || limit > 50000)
                throw Error('Limit must be 1-50000.');
            const { readDiagnostics } = await import('../../gateway/diagnostics.js');
            for (const row of readDiagnostics(getTarsHome(), options.trace, limit))
                console.log(
                    JSON.stringify(row, (_key, value) => (value === null ? undefined : value))
                );
        });
    group
        .command('status')
        .description('List configuration and paired devices')
        .action(() => {
            heading();
            const home = getTarsHome();
            const settings = listener(home);
            if (!settings) {
                console.log('  Not configured. Run tars companion setup.');
                return;
            }
            console.log(
                `  ${settings.enabled ? 'Enabled' : 'Disabled'} · ${settings.origin} · loopback ${settings.port}`
            );
            console.log(`  Fingerprint: ${getGatewayFingerprint(home)}`);
            const devices = listGatewayDevices(home);
            if (!devices.length) console.log('  No paired devices.');
            for (const device of devices)
                console.log(
                    `  ${device.id} · ${device.name} · ${device.lastSeenAt ?? 'not seen yet'}`
                );
        });
    group
        .command('revoke <id>')
        .description('End access for a paired device')
        .action((id: string) => {
            if (!revokeGatewayDevice(getTarsHome(), id))
                throw new Error('No active device with that ID.');
            console.log('Device revoked.');
        });
    group
        .command('disable')
        .description('Disable the gateway on the next restart')
        .action(() => {
            const home = getTarsHome();
            const current = listener(home);
            if (current) configure(home, { ...current, enabled: false });
            console.log('Restart Tars to close the gateway. Pairings are preserved.');
        });
}

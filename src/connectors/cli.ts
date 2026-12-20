import { createConnectors, type ConnectorHealth, type ConnectorOperation } from './index.js';
import { gwsConfigDir } from './transport.js';
import { address, ConnectorError, connectorProvider } from './types.js';
import { microsoftClientId } from './store.js';

const usage = `tars connect status
  tars connect setup <google|microsoft>
  tars connect google <calendar|mail|both> <account-email>
  tars connect microsoft <calendar|mail|both> <account-email> <public-client-id>
  tars connect check <google|microsoft>
  tars connect disconnect <google|microsoft>`;

function setupGuide(home: string, provider: 'google' | 'microsoft'): string {
    if (provider === 'microsoft') {
        return `Register a Microsoft Entra public client that supports personal Microsoft accounts and enable public client flows. Add delegated Microsoft Graph User.Read and only the requested Calendars.ReadBasic and/or Mail.ReadBasic permissions. Tars requests offline_access for renewal. Do not add a client secret. Then run:\n  tars connect microsoft <calendar|mail|both> <account-email> <public-client-id>\nComplete sign-in yourself with the short-lived code shown in the local terminal. Use the account's primary address. Tars never asks for your password.`;
    }
    return `Install the reviewed community Google Workspace CLI (gws), not gwscli. Use a dedicated Desktop OAuth client with Google Calendar API and/or Gmail API enabled. Follow the installed version's \`gws auth login --help\` in an owner terminal. Set GOOGLE_WORKSPACE_CLI_CONFIG_DIR to this private Tars profile for the login (do not export or copy tokens):\n  ${gwsConfigDir(home)}\nGrant only calendar.calendarlist.readonly + calendar.events.readonly for calendar and/or gmail.metadata for mail (prefix each scope with https://www.googleapis.com/auth/). Then run:\n  tars connect google <calendar|mail|both> <account-email>\nTars validates the selected primary account before enabling it.`;
}

function formatHealth(item: ConnectorHealth): string {
    const scopes = item.operations.length ? ` [${item.operations.join(', ')}]` : '';
    const checked = item.checkedAt ? `; last checked ${item.checkedAt}` : '';
    const account = item.accountLabel ? ` (${item.accountLabel})` : '';
    return `${item.name}${account}: ${item.status}${scopes}${checked}${item.detail ? `. ${item.detail}` : ''}`;
}

function requestedOperations(value: string | undefined): ConnectorOperation[] | undefined {
    return value === 'both'
        ? ['calendar', 'mail']
        : value === 'calendar' || value === 'mail'
          ? [value]
          : undefined;
}

/** Owner-local CLI only. Device codes must never be returned via the gateway, tools, or logs. */
export async function runConnectorCli(home: string, args: readonly string[]): Promise<number> {
    const [action = 'status', argument, expectedAddress, clientId] = args;
    const connectors = createConnectors(home);
    const parsedProvider = connectorProvider.safeParse(argument);
    const stop = new AbortController();
    const interrupt = () => stop.abort();
    process.once('SIGINT', interrupt);
    try {
        if (action === 'status' && args.length <= 1) {
            console.log((await connectors.listHealth()).map(formatHealth).join('\n'));
            return 0;
        }
        if (action === 'help' && args.length === 1) {
            console.log(usage);
            return 0;
        }
        if (action === 'setup' && args.length === 2 && parsedProvider.success) {
            console.log(setupGuide(home, parsedProvider.data));
            return 0;
        }
        if (action === 'check' && args.length === 2 && parsedProvider.success) {
            const result = await connectors.check(parsedProvider.data, stop.signal);
            console.log(formatHealth(result));
            return result.status === 'ready' ? 0 : 1;
        }
        if (action === 'disconnect' && args.length === 2 && parsedProvider.success) {
            console.log(formatHealth(await connectors.disconnect(parsedProvider.data)));
            console.log(
                'Tars access removed. To revoke provider consent, use the provider account settings.'
            );
            return 0;
        }
        const operations = requestedOperations(argument);
        const account = address.safeParse(expectedAddress);
        if (action === 'google' && args.length === 3 && operations && account.success) {
            console.log(
                formatHealth(await connectors.connectGoogle(operations, account.data, stop.signal))
            );
            return 0;
        }
        const client = microsoftClientId.safeParse(clientId);
        if (
            action === 'microsoft' &&
            args.length === 4 &&
            operations &&
            account.success &&
            client.success
        ) {
            if (!process.stdin.isTTY || !process.stderr.isTTY) {
                console.error('Microsoft sign-in requires an interactive owner terminal.');
                return 1;
            }
            const result = await connectors.connectMicrosoft(
                client.data,
                operations,
                account.data,
                (prompt) => {
                    process.stderr.write(
                        `Open ${prompt.verificationUri} and enter ${prompt.userCode} before ${prompt.expiresAt}.\n`
                    );
                },
                stop.signal
            );
            console.log(formatHealth(result));
            return 0;
        }
        console.error(usage);
        return 1;
    } catch (error) {
        console.error(
            stop.signal.aborted
                ? 'Connection command cancelled.'
                : error instanceof ConnectorError
                  ? error.message
                  : 'Connection command failed.'
        );
        return stop.signal.aborted ? 130 : 1;
    } finally {
        process.off('SIGINT', interrupt);
    }
}

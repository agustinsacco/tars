import { setTimeout as wait } from 'node:timers/promises';
import { cancelOAuth, changeGrants, oauthRedirect, startOAuth } from './management.js';
import { createConnectors, type ConnectorHealth, type ConnectorOperation } from './index.js';
import { gwsConfigDir } from './transport.js';
import { address, ConnectorError, connectorProvider } from './types.js';
import { ConnectionStore, microsoftClientId } from './store.js';

export const usage = `tars connect status
  tars connect setup <google|microsoft>
  tars connect register <google|microsoft>
  tars connect oauth <google|microsoft> <calendar|mail|both> <primary-email>
  tars connect grants <google|microsoft> <calendar|mail|both|none>
  tars connect google <calendar|mail|both> <account-email>
  tars connect microsoft <calendar|mail|both> <account-email> <public-client-id>
  tars connect check <google|microsoft>
  tars connect disconnect <google|microsoft>`;

function registrationGuide(home: string, provider: 'google' | 'microsoft') {
    const redirect = oauthRedirect(home);
    const steps =
        provider === 'google'
            ? `In Google Cloud, enable Google Calendar API and/or Gmail API. Configure the consent screen (add your account as a test user if needed). Create a dedicated Web application OAuth client. Only calendar.calendarlist.readonly + calendar.events.readonly and/or gmail.metadata are requested; verification or administrator approval may be required.`
            : `In Microsoft Entra, register a dedicated Web app supporting personal Microsoft accounts. Add delegated Graph User.Read, offline_access and only the requested Calendars.ReadBasic and/or Mail.ReadBasic permissions. Create a client secret and use its value, not its ID.`;
    return `Browser sign-in (recommended)\n${steps}\n${redirect ? `Set the exact Web redirect URI: ${redirect}` : 'Enable the HTTPS companion listener first, then repeat setup for the exact redirect URI.'}\nKeep the host running and use a browser that can reach it. On the host, run once:\n  tars connect register ${provider}\nThen open Accounts in the companion or run:\n  tars connect oauth ${provider} <calendar|mail|both> <primary-email>\nNever share sign-in links or enter secrets in chat.`;
}

function setupGuide(home: string, provider: 'google' | 'microsoft'): string {
    if (provider === 'microsoft') {
        return `Register a Microsoft Entra public client that supports personal Microsoft accounts and enable public client flows. Add delegated Microsoft Graph User.Read and only the requested Calendars.ReadBasic and/or Mail.ReadBasic permissions. Tars requests offline_access for renewal. Do not add a client secret. Then run:\n  tars connect microsoft <calendar|mail|both> <account-email> <public-client-id>\nComplete sign-in yourself with the short-lived code shown in the local terminal. Use the account's primary address. Tars never asks for your password.`;
    }
    return `Install the reviewed community Google Workspace CLI (gws), not gwscli. Use a dedicated Desktop OAuth client with Google Calendar API and/or Gmail API enabled. Follow the installed version's \`gws auth login --help\` in an owner terminal. Set GOOGLE_WORKSPACE_CLI_CONFIG_DIR to this private Tars profile for the login (do not export or copy tokens):\n  ${gwsConfigDir(home)}\nGrant only calendar.calendarlist.readonly + calendar.events.readonly for calendar and/or gmail.metadata for mail (prefix each scope with https://www.googleapis.com/auth/). Then run:\n  tars connect google <calendar|mail|both> <account-email>\nTars validates the selected primary account before enabling it.`;
}

function formatHealth(item: ConnectorHealth): string {
    const scopes = item.operations.length
        ? ` [${item.operations.join(', ')}]`
        : item.accountId
          ? ' [reads paused]'
          : '';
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
            console.log(registrationGuide(home, parsedProvider.data));
            console.log(
                '\nAlternative host-only setup (no companion required)\n' +
                    setupGuide(home, parsedProvider.data)
            );
            return 0;
        }
        if (parsedProvider.success && ['register', 'oauth', 'grants'].includes(action)) {
            const provider = parsedProvider.data;
            const store = new ConnectionStore(home);
            const selected = requestedOperations(args[2]);
            if (action === 'grants' && args.length === 3 && (selected || args[2] === 'none')) {
                const account = await store.read(provider);
                if (!account) throw new ConnectorError('revoked');
                await changeGrants(home, {
                    provider,
                    accountId: account.id,
                    operations: selected ?? []
                });
                console.log(
                    'Updated local reads. Reconnect to request new scopes; revoke consent in provider settings.'
                );
                return 0;
            }
            if (!process.stdin.isTTY || !process.stderr.isTTY) {
                console.error('Browser sign-in requires an interactive owner terminal.');
                return 1;
            }
            const redirectUri = oauthRedirect(home);
            if (action === 'register' && args.length === 2) {
                console.error(registrationGuide(home, provider));
                if (!redirectUri) return 1;
                const { default: inquirer } = await import('inquirer');
                const details = await inquirer.prompt<{ clientId: string; clientSecret: string }>([
                    {
                        type: 'input',
                        name: 'clientId',
                        message: 'Web application client ID:',
                        validate: (value: string) =>
                            (provider === 'google'
                                ? /^[\w.-]+\.apps\.googleusercontent\.com$/.test(value)
                                : microsoftClientId.safeParse(value).success) ||
                            'Check the application client ID.'
                    },
                    {
                        type: 'password',
                        name: 'clientSecret',
                        message: 'Web application client secret (hidden):',
                        mask: '*'
                    }
                ]);
                if (stop.signal.aborted) return 130;
                await store.register(provider, { ...details, redirectUri });
                console.log(
                    'Registered. Open Accounts in the companion or use tars connect oauth.'
                );
                return 0;
            }
            if (
                action === 'oauth' &&
                args.length === 4 &&
                selected &&
                address.safeParse(args[3]).success
            ) {
                if (!redirectUri || (await store.client(provider))?.redirectUri !== redirectUri) {
                    console.error(registrationGuide(home, provider));
                    return 1;
                }
                const accountId = (await store.read(provider))?.id;
                const attempt = await startOAuth(home, {
                    provider,
                    operations: selected,
                    email: args[3],
                    accountId
                });
                process.stderr.write(
                    `Open in your browser within 10 minutes. Ctrl+C cancels.\n${attempt.url}\n`
                );
                try {
                    while (Date.now() < attempt.expiresAt) {
                        await wait(1500, undefined, { signal: stop.signal });
                        const pending = await store.pending(provider);
                        if (pending?.id !== attempt.attemptId || pending.stage === 'failed') break;
                    }
                    const result = (await connectors.listHealth()).find(
                        (item) => item.accountId === attempt.attemptId
                    );
                    if (result) {
                        console.log(formatHealth(result));
                        return 0;
                    }
                    console.error(
                        'Sign-in did not complete. Check the primary email, permissions and redirect URI, then try again.'
                    );
                    return 1;
                } finally {
                    await cancelOAuth(home, provider, attempt.attemptId);
                }
            }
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

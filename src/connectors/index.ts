import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { GoogleConnector } from './google.js';
import { MicrosoftConnector, type MicrosoftDevicePrompt } from './microsoft.js';
import {
    ConnectionStore,
    microsoftClientId,
    type Account,
    type GoogleAccount,
    type OAuthAttempt,
    type OAuthClient,
    type OAuthTokens,
    type MicrosoftAccount
} from './store.js';
import { createRuntime, throwIfCancelled, type ConnectorRuntimeOptions } from './transport.js';
import {
    address,
    assertGrantExpiry,
    calendarGrant,
    calendarRange,
    ConnectorError,
    connectorOperations,
    connectorProvider,
    inboxGrant,
    inboxRange,
    mailGrant,
    mailRange,
    names,
    type CalendarRead,
    type CalendarReadGrant,
    type CalendarWindow,
    type ConnectorCalendar,
    type ConnectorHealth,
    type ConnectorOperation,
    type ConnectorProvider,
    type ConnectorStatus,
    type InboxReadGrant,
    type MailFilter,
    type MailRead,
    type MailReadGrant
} from './types.js';

export type {
    CalendarEvent,
    CalendarRead,
    CalendarReadGrant,
    CalendarWindow,
    ConnectorCalendar,
    ConnectorHealth,
    ConnectorOperation,
    ConnectorProvider,
    ConnectorStatus,
    InboxReadGrant,
    MailHeader,
    MailRead,
    MailReadGrant
} from './types.js';
export type { MicrosoftDevicePrompt } from './microsoft.js';

function health(
    provider: ConnectorProvider,
    account?: Account,
    status: ConnectorStatus = account?.status ?? 'disconnected'
): ConnectorHealth {
    return {
        provider,
        name: names[provider],
        status,
        operations: account?.operations ?? [],
        accountId: account?.id,
        accountLabel: account?.accountLabel,
        checkedAt: account?.checkedAt,
        lastReadAt: account?.lastReadAt,
        detail:
            status === 'ready' || status === 'disconnected'
                ? undefined
                : new ConnectorError(status).message
    };
}

function maskedAddress(email: string): string {
    return `${email[0]}…${email.slice(email.lastIndexOf('@'))}`;
}

function requireAccount(account: Account | undefined, expectedId: string): Account {
    if (account?.id !== expectedId) throw new ConnectorError('revoked');
    return account;
}

function normalizeFailure(error: unknown, signal?: AbortSignal): ConnectorError {
    throwIfCancelled(signal);
    return error instanceof ConnectorError ? error : new ConnectorError('unavailable');
}

export function createConnectors(home: string, options: ConnectorRuntimeOptions = {}) {
    const resolvedHome = path.resolve(home);
    const store = new ConnectionStore(resolvedHome);
    const runtime = createRuntime(resolvedHome, options);
    const google = (account?: GoogleAccount) =>
        new GoogleConnector(runtime, account?.oauth?.tokens.accessToken);
    const microsoft = new MicrosoftConnector(runtime);
    const time = () => new Date(runtime.now()).toISOString();

    async function getHealth(provider: ConnectorProvider): Promise<ConnectorHealth> {
        try {
            return health(provider, await store.read(provider));
        } catch {
            return health(provider, undefined, 'unavailable');
        }
    }

    // Paired devices can attach the dedicated CLI profile, never replace another
    // connection or supersede an OAuth flow that started during verification.
    async function requireVacantGoogle() {
        const pending = await store.pending('google');
        if (
            (await store.read('google')) ||
            (pending && pending.stage !== 'failed' && pending.expiresAt > runtime.now())
        )
            throw new ConnectorError('revoked');
    }

    async function saveNew(
        account: Account,
        previousId: string | undefined,
        signal?: AbortSignal,
        attemptId?: string,
        requireVacant = false
    ): Promise<ConnectorHealth> {
        return store.locked(async () => {
            const current = await store.read(account.provider);
            throwIfCancelled(signal);
            if (current?.id !== previousId) throw new ConnectorError('revoked');
            if (requireVacant) await requireVacantGoogle();
            if (attemptId) {
                const flow = await store.pending(account.provider);
                if (
                    flow?.id !== attemptId ||
                    flow.stage !== 'exchanging' ||
                    flow.expiresAt <= runtime.now()
                )
                    throw new ConnectorError('revoked');
            }
            throwIfCancelled(signal);
            await store.write(account);
            await store.setPending(account.provider);
            return health(account.provider, account);
        });
    }

    async function authenticated(
        account: Account,
        signal?: AbortSignal,
        forceRefresh = false
    ): Promise<Account> {
        if (account.provider === 'google') {
            if (
                !account.oauth ||
                (!forceRefresh && account.oauth.tokens.expiresAt > runtime.now() + 30_000)
            )
                return account;
            return store.locked(async () => {
                const current = requireAccount(await store.read('google'), account.id);
                if (current.provider !== 'google' || !current.oauth)
                    throw new ConnectorError('revoked');
                if (!forceRefresh && current.oauth.tokens.expiresAt > runtime.now() + 30_000)
                    return current;
                const tokens = await google().tokens(
                    current.oauth,
                    current.consented ?? current.operations,
                    current.oauth.tokens,
                    signal
                );
                throwIfCancelled(signal);
                const refreshed = { ...current, oauth: { ...current.oauth, tokens } };
                await store.write(refreshed);
                return refreshed;
            });
        }
        const active =
            account.tokens.expiresAt <= runtime.now() + 30_000 || forceRefresh
                ? await store.locked(async () => {
                      const current = requireAccount(await store.read('microsoft'), account.id);
                      if (current.provider !== 'microsoft') throw new ConnectorError('unavailable');
                      if (!forceRefresh && current.tokens.expiresAt > runtime.now() + 30_000)
                          return current;
                      const refreshed = {
                          ...current,
                          tokens: await microsoft.refresh(current, signal)
                      };
                      await microsoft.assertIdentity(refreshed, signal);
                      throwIfCancelled(signal);
                      await store.write(refreshed);
                      return refreshed;
                  })
                : account;
        await microsoft.assertIdentity(active, signal);
        return active;
    }

    async function observe(
        account: Account,
        status: ConnectorStatus,
        read: boolean,
        signal?: AbortSignal
    ): Promise<ConnectorHealth> {
        if (status === 'disconnected') throw new ConnectorError('revoked');
        return store.locked(async () => {
            const current = requireAccount(await store.read(account.provider), account.id);
            throwIfCancelled(signal);
            if (current.status === 'revoked' && status !== 'revoked')
                throw new ConnectorError('revoked');
            if (read && current.status === 'expired') throw new ConnectorError('expired');
            const observedAt = time();
            // One successful operation doesn't revalidate the other operation's permissions.
            const keepLimited = read && current.status === 'limited';
            const updated = {
                ...current,
                status: keepLimited ? current.status : status,
                checkedAt: keepLimited ? current.checkedAt : observedAt,
                lastReadAt: read ? observedAt : current.lastReadAt
            };
            await store.write(updated);
            return health(updated.provider, updated);
        });
    }

    async function checkReads(account: Account, signal?: AbortSignal): Promise<void> {
        if (account.operations.includes('calendar')) {
            const window = { from: time(), to: new Date(runtime.now() + 86_400_000).toISOString() };
            if (account.provider === 'google')
                await google(account).calendar(account, window, signal, 1);
            else await microsoft.calendar(account, window, signal, 1);
        }
        if (account.operations.includes('mail')) {
            if (account.provider === 'google') await google(account).checkMail(account, signal);
            else await microsoft.checkMail(account, signal);
        }
    }

    async function performRead<T extends object>(
        provider: ConnectorProvider,
        operation: ConnectorOperation,
        accountId: string,
        perform: (account: Account, signal?: AbortSignal) => Promise<T>,
        signal?: AbortSignal
    ): Promise<T & { checkedAt: string }> {
        throwIfCancelled(signal);
        const account = requireAccount(await store.read(provider), accountId);
        if (!account.operations.includes(operation)) throw new ConnectorError('limited');
        if (account.status === 'revoked' || account.status === 'expired')
            throw new ConnectorError(account.status);
        try {
            const active = await authenticated(account, signal);
            const result = await perform(active, signal);
            const observed = await observe(account, 'ready', true, signal);
            throwIfCancelled(signal);
            return { ...result, checkedAt: observed.lastReadAt ?? time() };
        } catch (error) {
            const problem = normalizeFailure(error, signal);
            // If disconnected or replaced during provider I/O, never record or return stale evidence.
            await observe(account, problem.status, false, signal);
            throw problem;
        }
    }

    function calendarAccount(
        provider: ConnectorProvider,
        accountId: string,
        window: CalendarWindow,
        signal?: AbortSignal
    ): Promise<CalendarRead> {
        return performRead(
            provider,
            'calendar',
            accountId,
            (account, activeSignal) =>
                account.provider === 'google'
                    ? google(account).calendar(account, window, activeSignal)
                    : microsoft.calendar(account, window, activeSignal),
            signal
        );
    }

    async function mailAccount(
        scope: MailReadGrant | InboxReadGrant,
        filter: MailFilter,
        signal?: AbortSignal
    ): Promise<MailRead> {
        const result = await performRead(
            scope.provider,
            'mail',
            scope.accountId,
            (account, activeSignal) =>
                account.provider === 'google'
                    ? google(account).mail(account, filter, activeSignal)
                    : microsoft.mail(account, filter, activeSignal),
            grantSignal(scope.expiresAt, signal)
        );
        assertGrantExpiry(scope.expiresAt, runtime.now());
        return result;
    }

    function grantSignal(expiresAt: string, signal?: AbortSignal): AbortSignal {
        const now = runtime.now();
        assertGrantExpiry(expiresAt, now);
        const expiry = AbortSignal.timeout(Math.min(Date.parse(expiresAt) - now, 2_147_483_647));
        return signal ? AbortSignal.any([signal, expiry]) : expiry;
    }

    async function googleAccount(
        enabled: ConnectorOperation[],
        expected: string,
        oauth?: GoogleAccount['oauth'],
        signal?: AbortSignal
    ): Promise<GoogleAccount> {
        const identity = await new GoogleConnector(runtime, oauth?.tokens.accessToken).identify(
            enabled,
            signal
        );
        if (Object.values(identity).some((value) => value.toLowerCase() !== expected))
            throw new ConnectorError('revoked');
        const account: GoogleAccount = {
            ...identity,
            oauth,
            accountLabel: maskedAddress(expected),
            id: randomUUID(),
            version: 1,
            provider: 'google',
            operations: enabled,
            status: 'ready',
            checkedAt: time()
        };
        await checkReads(account, signal);
        return account;
    }

    async function microsoftAccount(
        client: string,
        enabled: ConnectorOperation[],
        expected: string,
        tokens: OAuthTokens,
        clientSecret?: string,
        signal?: AbortSignal
    ): Promise<MicrosoftAccount> {
        const profile = await microsoft.identify(tokens.accessToken, signal);
        if (
            ![profile.mail, profile.userPrincipalName].some(
                (value) => value?.toLowerCase() === expected
            )
        )
            throw new ConnectorError('revoked');
        const account: MicrosoftAccount = {
            clientId: client,
            clientSecret,
            tokens,
            profileId: profile.id,
            accountLabel: maskedAddress(expected),
            id: randomUUID(),
            version: 1,
            provider: 'microsoft',
            operations: enabled,
            status: 'ready',
            checkedAt: time()
        };
        await checkReads(account, signal);
        return account;
    }

    return {
        async listHealth(): Promise<ConnectorHealth[]> {
            return Promise.all(connectorProvider.options.map(getHealth));
        },
        async connectGoogle(
            operations: ConnectorOperation[],
            expectedAddress: string,
            signal?: AbortSignal,
            mode: 'host' | 'attach' = 'host'
        ): Promise<ConnectorHealth> {
            const enabled = connectorOperations.parse(operations);
            const expected = address.parse(expectedAddress).toLowerCase();
            if (mode === 'attach') await requireVacantGoogle();
            const previous = await store.read('google');
            const account = await googleAccount(enabled, expected, undefined, signal);
            return saveNew(account, previous?.id, signal, undefined, mode === 'attach');
        },
        async connectMicrosoft(
            clientId: string,
            operations: ConnectorOperation[],
            expectedAddress: string,
            prompt: (details: MicrosoftDevicePrompt) => void,
            signal?: AbortSignal
        ): Promise<ConnectorHealth> {
            const client = microsoftClientId.parse(clientId);
            const enabled = connectorOperations.parse(operations);
            const expected = address.parse(expectedAddress).toLowerCase();
            const previous = await store.read('microsoft');
            const tokens = await microsoft.authorize(client, enabled, prompt, signal);
            const account = await microsoftAccount(
                client,
                enabled,
                expected,
                tokens,
                undefined,
                signal
            );
            return saveNew(account, previous?.id, signal);
        },
        async completeOAuth(
            provider: ConnectorProvider,
            client: OAuthClient,
            flow: OAuthAttempt,
            code: string
        ): Promise<ConnectorHealth> {
            const { operations, email, verifier } = flow;
            const account =
                provider === 'google'
                    ? await googleAccount(operations, email, {
                          ...client,
                          tokens: await google().tokens(client, operations, { code, verifier })
                      })
                    : await microsoftAccount(
                          client.clientId,
                          operations,
                          email,
                          await microsoft.exchange(client, operations, code, verifier),
                          client.clientSecret
                      );
            return saveNew({ ...account, id: flow.id }, flow.previousId, undefined, flow.id);
        },
        async check(provider: ConnectorProvider, signal?: AbortSignal): Promise<ConnectorHealth> {
            const selected = connectorProvider.parse(provider);
            const account = await store.read(selected);
            if (!account || !account.operations.length || account.status === 'revoked')
                return health(selected, account);
            try {
                const current = await authenticated(account, signal, account.status === 'expired');
                await checkReads(current, signal);
                return await observe(current, 'ready', false, signal);
            } catch (error) {
                return await observe(
                    account,
                    normalizeFailure(error, signal).status,
                    false,
                    signal
                );
            }
        },
        async disconnect(
            provider: ConnectorProvider,
            expectedId?: string
        ): Promise<ConnectorHealth> {
            const selected = connectorProvider.parse(provider);
            return store.locked(async () => {
                if (expectedId) requireAccount(await store.read(selected), expectedId);
                await store.remove(selected);
                return health(selected);
            });
        },
        async listCalendar(
            window: CalendarWindow,
            signal?: AbortSignal
        ): Promise<ConnectorCalendar> {
            const range = calendarRange(window);
            const sources = await Promise.all(
                connectorProvider.options.map(async (provider) => {
                    throwIfCancelled(signal);
                    const current = await getHealth(provider);
                    if (!current.accountId || !current.operations.includes('calendar')) {
                        return { events: [], source: { ...current, complete: false } };
                    }
                    try {
                        const result = await calendarAccount(
                            provider,
                            current.accountId,
                            range,
                            signal
                        );
                        const latest = await getHealth(provider);
                        if (latest.accountId !== current.accountId || latest.status === 'revoked') {
                            return { events: [], source: { ...latest, complete: false } };
                        }
                        return {
                            events: result.events,
                            source: { ...latest, complete: result.complete }
                        };
                    } catch (error) {
                        throwIfCancelled(signal);
                        const latest = await getHealth(provider);
                        const status = normalizeFailure(error, signal).status;
                        return {
                            events: [],
                            source: {
                                ...latest,
                                ...(latest.accountId === current.accountId
                                    ? { status, detail: new ConnectorError(status).message }
                                    : {}),
                                complete: false
                            }
                        };
                    }
                })
            );
            throwIfCancelled(signal);
            return {
                events: sources
                    .flatMap(({ events }) => events)
                    .sort((a, b) => a.start.localeCompare(b.start)),
                sources: sources.map(({ source }) => source)
            };
        },
        async readCalendar(grant: CalendarReadGrant, signal?: AbortSignal): Promise<CalendarRead> {
            const scope = calendarGrant.parse(grant);
            const window = calendarRange({ from: scope.from, to: scope.to });
            const result = await calendarAccount(
                scope.provider,
                scope.accountId,
                window,
                grantSignal(scope.expiresAt, signal)
            );
            assertGrantExpiry(scope.expiresAt, runtime.now());
            return result;
        },
        async readMail(grant: MailReadGrant, signal?: AbortSignal): Promise<MailRead> {
            const scope = mailGrant.parse(grant);
            return mailAccount(
                scope,
                {
                    receivedAfter: mailRange(scope.receivedAfter, runtime.now()),
                    fromAddress: scope.fromAddress.toLowerCase()
                },
                signal
            );
        },
        async readInbox(grant: InboxReadGrant, signal?: AbortSignal): Promise<MailRead> {
            const scope = inboxGrant.parse(grant);
            return mailAccount(scope, inboxRange(scope, runtime.now()), signal);
        }
    };
}

export function listConnectorHealth(home: string): Promise<ConnectorHealth[]> {
    return createConnectors(home).listHealth();
}

/** Owner-authorized agenda projection. Do not expose this unscoped entry point as an agent tool. */
export function listConnectorCalendar(
    home: string,
    window: CalendarWindow,
    signal?: AbortSignal
): Promise<ConnectorCalendar> {
    return createConnectors(home).listCalendar(window, signal);
}

/** Grants must be derived by the host policy boundary, not deserialized from tool or client input. */
export function readConnectorCalendar(
    home: string,
    grant: CalendarReadGrant,
    signal?: AbortSignal
): Promise<CalendarRead> {
    return createConnectors(home).readCalendar(grant, signal);
}

/** Grants must be derived by the host policy boundary, not deserialized from tool or client input. */
export function readConnectorMail(
    home: string,
    grant: MailReadGrant,
    signal?: AbortSignal
): Promise<MailRead> {
    return createConnectors(home).readMail(grant, signal);
}

/** Host-issued bounded inbox grant, separate from the exact-sender contract. */
export function readConnectorInbox(
    home: string,
    grant: InboxReadGrant,
    signal?: AbortSignal
): Promise<MailRead> {
    return createConnectors(home).readInbox(grant, signal);
}

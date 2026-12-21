import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import { listener } from '../companion/preferences.js';
import { googleAuthorization, googleScopes } from './google.js';
import { createConnectors } from './index.js';
import { microsoftAuthorization, microsoftScopes } from './microsoft.js';
import { ConnectionStore, type OAuthAttempt } from './store.js';
import {
    accountIdSchema,
    address,
    ConnectorError,
    connectorOperations,
    connectorProvider,
    localOperations,
    type ConnectorProvider
} from './types.js';

const request = z.strictObject({ provider: connectorProvider });
const target = request.extend({ accountId: accountIdSchema });
const start = request.extend({
    accountId: accountIdSchema.optional(),
    email: address,
    operations: connectorOperations
});
const cancel = request.extend({ attemptId: accountIdSchema });
const grants = target.extend({ operations: localOperations });

export function oauthRedirect(home: string): string | undefined {
    const network = listener(home);
    return network?.enabled ? `${network.origin}/oauth-return` : undefined;
}

export async function startOAuth(home: string, input: z.infer<typeof start>) {
    const { provider, email, operations, accountId } = start.parse(input);
    const store = new ConnectionStore(home);
    return store.locked(async () => {
        const client = await store.client(provider);
        if (!client || client.redirectUri !== oauthRedirect(home))
            throw new ConnectorError('unavailable');
        if ((await store.read(provider))?.id !== accountId) throw new ConnectorError('revoked');
        const state = `${provider}.${randomBytes(32).toString('base64url')}`;
        const verifier = randomBytes(32).toString('base64url');
        const flow: OAuthAttempt = {
            id: randomUUID(),
            previousId: accountId,
            operations,
            email: email.toLowerCase(),
            state,
            verifier,
            expiresAt: Date.now() + 600_000,
            stage: 'waiting'
        };
        const google = provider === 'google';
        const url = new URL(google ? googleAuthorization : microsoftAuthorization);
        url.search = new URLSearchParams({
            client_id: client.clientId,
            redirect_uri: client.redirectUri,
            response_type: 'code',
            scope: (google ? googleScopes(operations) : microsoftScopes(operations)).join(' '),
            state,
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
            code_challenge_method: 'S256',
            prompt: 'consent',
            ...(google
                ? { access_type: 'offline', include_granted_scopes: 'false' }
                : { response_mode: 'query' })
        }).toString();
        await store.setPending(provider, flow);
        return { url: url.href, attemptId: flow.id, expiresAt: flow.expiresAt };
    });
}

/** Only the exact configured callback may claim one pending attempt. No client-provided endpoints. */
export async function finishOAuthReturn(home: string, url: string): Promise<void> {
    const invalid = new ConnectorError('revoked');
    const redirect = oauthRedirect(home);
    if (!redirect || url.length > 16_384 || !url.startsWith(`${redirect}?`) || url.includes('#'))
        throw invalid;
    const params = new URL(url).searchParams;
    const state = params.get('state') ?? '';
    const provider = connectorProvider.safeParse(state.split('.')[0]).data;
    const code = params.get('code');
    if (
        !provider ||
        !/^(google|microsoft)\.[A-Za-z0-9_-]{43}$/.test(state) ||
        params.getAll('state').length !== 1 ||
        params.getAll('code').length + params.getAll('error').length !== 1 ||
        params.getAll('iss').length > 1 ||
        (params.has('iss') &&
            (provider !== 'google' || params.get('iss') !== 'https://accounts.google.com'))
    )
        throw invalid;
    const store = new ConnectionStore(home);
    const { flow, client } = await store.locked(async () => {
        const flow = await store.pending(provider);
        if (
            !flow ||
            flow.stage !== 'waiting' ||
            flow.expiresAt <= Date.now() ||
            Buffer.byteLength(state) !== Buffer.byteLength(flow.state) ||
            !timingSafeEqual(Buffer.from(state), Buffer.from(flow.state))
        )
            throw invalid;
        const client = await store.client(provider);
        if (!client || client.redirectUri !== redirect) throw invalid;
        // Consume before network I/O. A cancellation or replacement also blocks the final commit.
        await store.setPending(provider, { ...flow, state: '', verifier: '', stage: 'exchanging' });
        return { flow, client };
    });
    try {
        if (!code) throw invalid;
        await createConnectors(home).completeOAuth(provider, client, flow, code);
    } catch {
        await store.locked(async () => {
            const current = await store.pending(provider);
            if (current?.id === flow.id)
                await store.setPending(provider, { ...current, stage: 'failed' });
        });
        throw invalid;
    }
}

export async function cancelOAuth(home: string, provider: ConnectorProvider, attemptId: string) {
    const store = new ConnectionStore(home);
    await store.locked(async () => {
        if ((await store.pending(provider))?.id === attemptId) await store.setPending(provider);
    });
}

export async function changeGrants(home: string, input: z.infer<typeof grants>) {
    const { provider, accountId, operations } = grants.parse(input);
    const store = new ConnectionStore(home);
    await store.locked(async () => {
        const account = await store.read(provider);
        if (account?.id !== accountId) throw new ConnectorError('revoked');
        const consented = account.consented ?? account.operations;
        if (operations.some((op) => !consented.includes(op))) throw new ConnectorError('limited');
        await store.setPending(provider);
        // Invalidate outstanding read grants, including in-flight results.
        await store.write({ ...account, id: randomUUID(), operations, consented });
    });
}

/** Paired owner routes only. Project health, not stored credentials, scopes or provider responses. */
export async function handleAccountManagement(
    home: string,
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal
) {
    const connectors = createConnectors(home);
    if (method === 'GET' && path === '/v2/accounts/status') {
        const store = new ConnectionStore(home);
        const redirectUri = oauthRedirect(home);
        const accounts = await Promise.all(
            (await connectors.listHealth()).map(async (health) => {
                const { provider } = health;
                const client = await store.client(provider);
                const flow = await store.pending(provider);
                const account = health.accountId ? await store.read(provider) : undefined;
                return {
                    ...health,
                    googleMethod:
                        account?.provider === 'google'
                            ? account.oauth
                                ? 'oauth'
                                : 'gws'
                            : undefined,
                    registered: Boolean(redirectUri && client?.redirectUri === redirectUri),
                    consented: account?.consented ?? health.operations,
                    pending:
                        flow && flow.expiresAt > Date.now()
                            ? { id: flow.id, stage: flow.stage, expiresAt: flow.expiresAt }
                            : undefined
                };
            })
        );
        return { accounts, redirectUri };
    }
    if (method !== 'POST') return undefined;
    switch (path) {
        case '/v2/accounts/gws': {
            const { email, operations } = z
                .strictObject({
                    provider: z.literal('google'),
                    email: address,
                    operations: connectorOperations
                })
                .parse(body);
            // Bound all CLI probes together below the paired client's 15 s deadline.
            const deadline = AbortSignal.timeout(12000);
            await connectors.connectGoogle(
                operations,
                email,
                signal ? AbortSignal.any([deadline, signal]) : deadline,
                'attach'
            );
            break;
        }
        case '/v2/accounts/start':
            return startOAuth(home, start.parse(body));
        case '/v2/accounts/cancel': {
            const { provider, attemptId } = cancel.parse(body);
            await cancelOAuth(home, provider, attemptId);
            break;
        }
        case '/v2/accounts/check':
            return connectors.check(request.parse(body).provider);
        case '/v2/accounts/grants':
            await changeGrants(home, grants.parse(body));
            break;
        case '/v2/accounts/disconnect': {
            const { provider, accountId } = target.parse(body);
            return connectors.disconnect(provider, accountId);
        }
        default:
            return undefined;
    }
    return { ok: true };
}

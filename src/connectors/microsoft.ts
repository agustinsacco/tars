import { z } from 'zod';

import { type MicrosoftAccount, type OAuthClient, type OAuthTokens } from './store.js';
import { httpFailure, throwIfCancelled, type ConnectorRuntime } from './transport.js';
import {
    address,
    ConnectorError,
    displayText,
    eventOverlapsWindow,
    instant,
    MAX_CALENDAR_EVENTS,
    MAX_MAIL_HEADERS,
    providerData,
    type CalendarEvent,
    type CalendarWindow,
    type ConnectorOperation,
    type MailFilter,
    type MailHeader
} from './types.js';

const AUTH = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/';
export const microsoftAuthorization = new URL('authorize', AUTH).href;
const GRAPH = 'https://graph.microsoft.com/v1.0/';
const permission = { calendar: 'Calendars.ReadBasic', mail: 'Mail.ReadBasic' } as const;
const id = z.string().min(1).max(512);
const token = z.string().min(1).max(32_768);
const tokenResponse = z.object({
    access_token: token,
    refresh_token: token.optional(),
    expires_in: z.number().int().positive().max(86_400),
    token_type: z.string(),
    scope: z.string().min(1).max(500)
});
const deviceResponse = z.object({
    device_code: token,
    user_code: z.string().regex(/^[A-Z0-9-]{4,32}$/),
    verification_uri: z.url().max(200),
    expires_in: z.number().int().positive().max(900),
    interval: z.number().int().positive().max(60)
});
const oauthError = z.object({ error: z.string() });
const profileResponse = z.object({
    id,
    mail: z.string().nullish(),
    userPrincipalName: z.string().nullish()
});
const graphTime = z.object({
    dateTime: z.iso.datetime({ local: true }),
    timeZone: z.literal('UTC')
});
const events = z.object({
    value: z
        .array(
            z.object({
                id,
                subject: z.string().nullish(),
                isCancelled: z.boolean(),
                isAllDay: z.boolean(),
                start: graphTime,
                end: graphTime,
                originalStartTimeZone: z.string().max(128).nullish()
            })
        )
        .max(MAX_CALENDAR_EVENTS),
    '@odata.nextLink': z.string().min(1).optional()
});
const messages = z.object({
    value: z
        .array(
            z.object({
                id,
                subject: z.string().nullish(),
                conversationId: id.nullish(),
                receivedDateTime: instant,
                isRead: z.boolean().optional(),
                from: z
                    .object({ emailAddress: z.object({ address: z.string().nullish() }).nullish() })
                    .nullish()
            })
        )
        .max(MAX_MAIL_HEADERS),
    '@odata.nextLink': z.string().min(1).optional()
});

export interface MicrosoftDevicePrompt {
    verificationUri: string;
    userCode: string;
    expiresAt: string;
}

export function microsoftScopes(operations: ConnectorOperation[]): string[] {
    return ['offline_access', 'User.Read', ...operations.map((operation) => permission[operation])];
}

function authFailure(error: string | undefined, status: number): ConnectorError {
    if (
        error === 'invalid_grant' ||
        error === 'expired_token' ||
        error === 'interaction_required'
    ) {
        return new ConnectorError('expired');
    }
    if (
        error === 'authorization_declined' ||
        error === 'access_denied' ||
        error === 'consent_required'
    ) {
        return new ConnectorError('revoked');
    }
    if (error === 'invalid_scope') return new ConnectorError('limited');
    return httpFailure(status);
}

function utc(value: string): string {
    return new Date(value.endsWith('Z') ? value : `${value}Z`).toISOString();
}

export class MicrosoftConnector {
    constructor(private readonly runtime: ConnectorRuntime) {}

    private oauth(
        endpoint: 'devicecode' | 'token',
        params: Record<string, string>,
        signal?: AbortSignal
    ) {
        return this.runtime.request(
            new URL(endpoint, AUTH),
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/x-www-form-urlencoded',
                    accept: 'application/json'
                },
                body: new URLSearchParams(params)
            },
            signal
        );
    }

    private tokens(
        body: unknown,
        operations: ConnectorOperation[],
        previous?: OAuthTokens
    ): OAuthTokens {
        const result = providerData(tokenResponse, body);
        const requested = microsoftScopes(operations).map((scope) => scope.toLowerCase());
        const granted = result.scope
            .trim()
            .split(/\s+/)
            .map((scope) => scope.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, ''));
        const allowed = [...requested, 'openid', 'profile', 'email'];
        if (
            !requested.slice(1).every((scope) => granted.includes(scope)) ||
            granted.some((scope) => !allowed.includes(scope))
        ) {
            throw new ConnectorError('limited');
        }
        const refreshToken = result.refresh_token ?? previous?.refreshToken;
        if (result.token_type.toLowerCase() !== 'bearer' || !refreshToken)
            throw new ConnectorError('unavailable');
        return {
            accessToken: result.access_token,
            refreshToken,
            expiresAt: this.runtime.now() + result.expires_in * 1000
        };
    }

    async authorize(
        clientId: string,
        operations: ConnectorOperation[],
        prompt: (details: MicrosoftDevicePrompt) => void,
        signal?: AbortSignal
    ): Promise<OAuthTokens> {
        const response = await this.oauth(
            'devicecode',
            { client_id: clientId, scope: microsoftScopes(operations).join(' ') },
            signal
        );
        if (response.status !== 200)
            throw authFailure(oauthError.safeParse(response.body).data?.error, response.status);
        const device = providerData(deviceResponse, response.body);
        const verification = new URL(device.verification_uri);
        if (
            verification.href !== 'https://www.microsoft.com/devicelogin' &&
            verification.href !== 'https://microsoft.com/devicelogin'
        ) {
            throw new ConnectorError('unavailable');
        }
        const deadline = this.runtime.now() + device.expires_in * 1000;
        let interval = device.interval * 1000;
        throwIfCancelled(signal);
        prompt({
            verificationUri: verification.href,
            userCode: device.user_code,
            expiresAt: new Date(deadline).toISOString()
        });
        while (this.runtime.now() + interval < deadline) {
            await this.runtime.wait(interval, signal);
            throwIfCancelled(signal);
            if (this.runtime.now() >= deadline) break;
            const result = await this.oauth(
                'token',
                {
                    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                    client_id: clientId,
                    device_code: device.device_code
                },
                signal
            );
            if (result.status === 200) {
                if (this.runtime.now() >= deadline) break;
                return this.tokens(result.body, operations);
            }
            const error = oauthError.safeParse(result.body).data?.error;
            if (error === 'authorization_pending') continue;
            if (error === 'slow_down') {
                interval += 5_000;
                continue;
            }
            throw authFailure(error, result.status);
        }
        throw new ConnectorError('expired');
    }

    async exchange(
        client: OAuthClient,
        operations: ConnectorOperation[],
        code: string,
        verifier: string
    ): Promise<OAuthTokens> {
        const result = await this.oauth('token', {
            grant_type: 'authorization_code',
            client_id: client.clientId,
            client_secret: client.clientSecret,
            redirect_uri: client.redirectUri,
            code,
            code_verifier: verifier,
            scope: microsoftScopes(operations).join(' ')
        });
        if (result.status !== 200)
            throw authFailure(oauthError.safeParse(result.body).data?.error, result.status);
        return this.tokens(result.body, operations);
    }

    async refresh(account: MicrosoftAccount, signal?: AbortSignal): Promise<OAuthTokens> {
        const result = await this.oauth(
            'token',
            {
                grant_type: 'refresh_token',
                client_id: account.clientId,
                ...(account.clientSecret ? { client_secret: account.clientSecret } : {}),
                scope: microsoftScopes(account.consented ?? account.operations).join(' '),
                refresh_token: account.tokens.refreshToken
            },
            signal
        );
        if (result.status !== 200)
            throw authFailure(oauthError.safeParse(result.body).data?.error, result.status);
        return this.tokens(result.body, account.consented ?? account.operations, account.tokens);
    }

    private async get(
        endpoint: 'me' | 'me/calendarView' | 'me/mailFolders/inbox/messages',
        query: Record<string, string>,
        accessToken: string,
        signal?: AbortSignal
    ): Promise<unknown> {
        const url = new URL(endpoint, GRAPH);
        url.search = new URLSearchParams(query).toString();
        const result = await this.runtime.request(
            url,
            {
                method: 'GET',
                headers: {
                    authorization: `Bearer ${accessToken}`,
                    accept: 'application/json',
                    prefer: 'outlook.timezone="UTC", IdType="ImmutableId"'
                }
            },
            signal
        );
        if (result.status !== 200) throw httpFailure(result.status);
        return result.body;
    }

    async identify(accessToken: string, signal?: AbortSignal) {
        return providerData(
            profileResponse,
            await this.get('me', { $select: 'id,mail,userPrincipalName' }, accessToken, signal)
        );
    }

    async assertIdentity(account: MicrosoftAccount, signal?: AbortSignal): Promise<void> {
        const result = await this.get('me', { $select: 'id' }, account.tokens.accessToken, signal);
        if (providerData(z.object({ id }), result).id !== account.profileId) {
            throw new ConnectorError('revoked');
        }
    }

    async calendar(
        account: MicrosoftAccount,
        window: CalendarWindow,
        signal?: AbortSignal,
        limit = MAX_CALENDAR_EVENTS
    ): Promise<{ events: CalendarEvent[]; complete: boolean }> {
        const result = await this.get(
            'me/calendarView',
            {
                startDateTime: window.from,
                endDateTime: window.to,
                $top: String(limit),
                $select: 'id,subject,isCancelled,isAllDay,start,end,originalStartTimeZone',
                $orderby: 'start/dateTime'
            },
            account.tokens.accessToken,
            signal
        );
        const page = providerData(events, result);
        return {
            events: page.value
                .filter((event) => !event.isCancelled)
                .map((event): CalendarEvent => {
                    const start = utc(event.start.dateTime);
                    const end = utc(event.end.dateTime);
                    if (end < start || (event.isAllDay && end === start))
                        throw new ConnectorError('unavailable');
                    return {
                        id: event.id,
                        accountId: account.id,
                        provider: account.provider,
                        title: displayText(event.subject ?? undefined) || 'Untitled event',
                        start,
                        end,
                        allDay: event.isAllDay,
                        sourceTimeZone: event.originalStartTimeZone ?? undefined
                    };
                })
                .filter((event) => eventOverlapsWindow(event, window)),
            complete: !page['@odata.nextLink']
        };
    }

    async checkMail(account: MicrosoftAccount, signal?: AbortSignal): Promise<void> {
        const result = await this.get(
            'me/mailFolders/inbox/messages',
            { $top: '1', $select: 'id' },
            account.tokens.accessToken,
            signal
        );
        providerData(z.object({ value: z.array(z.object({ id })).max(1) }), result);
    }

    async mail(
        account: MicrosoftAccount,
        filter: MailFilter,
        signal?: AbortSignal
    ): Promise<{ messages: MailHeader[]; complete: boolean }> {
        const limit = 'limit' in filter ? filter.limit : MAX_MAIL_HEADERS;
        const unread = 'unread' in filter && filter.unread;
        const condition =
            'fromAddress' in filter
                ? `from/emailAddress/address eq '${filter.fromAddress.replaceAll("'", "''")}'`
                : `receivedDateTime lt ${filter.receivedBefore}${unread ? ' and isRead eq false' : ''}`;
        const result = await this.get(
            'me/mailFolders/inbox/messages',
            {
                $top: String(limit),
                $select:
                    'id,conversationId,subject,from,receivedDateTime' + (unread ? ',isRead' : ''),
                $orderby: 'receivedDateTime desc',
                $filter: `receivedDateTime ge ${filter.receivedAfter} and ${condition}`
            },
            account.tokens.accessToken,
            signal
        );
        const page = providerData(messages, result);
        let complete = !page['@odata.nextLink'];
        const matches: MailHeader[] = [];
        for (const item of page.value) {
            const from = address.safeParse(item.from?.emailAddress?.address?.toLowerCase());
            const receivedAt = new Date(item.receivedDateTime).toISOString();
            if (
                !from.success ||
                receivedAt < filter.receivedAfter ||
                ('fromAddress' in filter
                    ? from.data !== filter.fromAddress
                    : receivedAt >= filter.receivedBefore || (unread && item.isRead !== false))
            ) {
                complete = false;
                continue;
            }
            matches.push({
                accountId: account.id,
                provider: account.provider,
                id: item.id,
                conversationId: item.conversationId ?? undefined,
                fromAddress: from.data,
                subject: displayText(item.subject ?? undefined),
                receivedAt
            });
        }
        matches.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
        return { messages: matches.slice(0, limit), complete: complete && matches.length <= limit };
    }
}

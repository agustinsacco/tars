import { z } from 'zod';

import { type GoogleAccount, type OAuthClient, type OAuthTokens } from './store.js';
import { type ConnectorRuntime, throwIfCancelled, httpFailure } from './transport.js';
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
    type InboxFilter,
    type MailFilter,
    type MailHeader
} from './types.js';

export const googleAuthorization = 'https://accounts.google.com/o/oauth2/v2/auth';
export function googleScopes(operations: ConnectorOperation[]) {
    return operations
        .flatMap((op) =>
            op === 'calendar'
                ? ['calendar.calendarlist.readonly', 'calendar.events.readonly']
                : ['gmail.metadata']
        )
        .map((scope) => `https://www.googleapis.com/auth/${scope}`);
}

const token = z.string().min(1).max(32_768);
const tokenResponse = z.object({
    access_token: token,
    refresh_token: token.optional(),
    expires_in: z.number().int().positive().max(86_400),
    token_type: z.string(),
    scope: z.string().max(1024).optional()
});

const id = z.string().min(1).max(512);
const primaryCalendar = z.object({ id });
const gmailProfile = z.object({ emailAddress: address });
const eventTime = z.union([
    z.object({ dateTime: instant, timeZone: z.string().optional() }),
    z.object({ date: z.iso.date(), timeZone: z.string().optional() })
]);
const events = z.object({
    items: z
        .array(
            z.object({
                id,
                summary: z.string().optional(),
                status: z.string().optional(),
                start: eventTime.optional(),
                end: eventTime.optional()
            })
        )
        .max(MAX_CALENDAR_EVENTS)
        .default([]),
    nextPageToken: id.optional(),
    timeZone: z.string().min(1).max(128)
});
const messages = z
    .object({
        messages: z.array(z.object({ id })).max(MAX_MAIL_HEADERS).optional(),
        nextPageToken: id.optional(),
        resultSizeEstimate: z.number().int().nonnegative().optional()
    })
    .refine(
        (page) =>
            page.messages !== undefined ||
            page.resultSizeEstimate === 0 ||
            page.nextPageToken !== undefined
    );
const envelope = z.object({
    id,
    internalDate: z.string().regex(/^\d{1,15}$/),
    labelIds: z.array(id).optional()
});
const metadata = envelope.extend({
    threadId: id.optional(),
    payload: z.object({
        headers: z.array(z.object({ name: z.string(), value: z.string() })).max(8)
    })
});

function inboxMatch(item: z.infer<typeof envelope>, filter: InboxFilter) {
    const at = Number(item.internalDate);
    return (
        item.labelIds?.includes('INBOX') &&
        (!filter.unread || item.labelIds.includes('UNREAD')) &&
        at >= Date.parse(filter.receivedAfter) &&
        at < Date.parse(filter.receivedBefore)
    );
}

function mailFrom(value: string): string | undefined {
    // Gmail returns a raw From header. Unrecognized syntax is incomplete evidence, not a non-match.
    const trimmed = value.trim();
    const bracket = trimmed.lastIndexOf('<');
    const candidate =
        bracket >= 0 && trimmed.endsWith('>') ? trimmed.slice(bracket + 1, -1) : trimmed;
    const parsed = address.safeParse(candidate.trim());
    return parsed.success ? parsed.data.toLowerCase() : undefined;
}

export class GoogleConnector {
    constructor(
        private readonly runtime: ConnectorRuntime,
        private readonly accessToken?: string
    ) {}

    async tokens(
        client: OAuthClient,
        operations: ConnectorOperation[],
        grant: { code: string; verifier: string } | { refreshToken: string },
        signal?: AbortSignal
    ): Promise<OAuthTokens> {
        const params = new URLSearchParams({
            client_id: client.clientId,
            client_secret: client.clientSecret
        });
        if ('code' in grant) {
            params.set('grant_type', 'authorization_code');
            params.set('code', grant.code);
            params.set('code_verifier', grant.verifier);
            params.set('redirect_uri', client.redirectUri);
        } else {
            params.set('grant_type', 'refresh_token');
            params.set('refresh_token', grant.refreshToken);
        }
        const response = await this.runtime.request(
            new URL('https://oauth2.googleapis.com/token'),
            { method: 'POST', body: params },
            signal
        );
        if (response.status !== 200) {
            if (z.object({ error: z.literal('invalid_grant') }).safeParse(response.body).success)
                throw new ConnectorError('expired');
            throw httpFailure(response.status);
        }
        const result = providerData(tokenResponse, response.body);
        const requested = googleScopes(operations);
        // A refresh may omit the unchanged scope. Never accept broader or partial consent.
        if (result.scope !== undefined || 'code' in grant) {
            const granted = result.scope?.trim().split(/\s+/) ?? [];
            if (
                requested.some((scope) => !granted.includes(scope)) ||
                granted.some((scope) => !requested.includes(scope))
            )
                throw new ConnectorError('limited');
        }
        const refreshToken =
            result.refresh_token ?? ('refreshToken' in grant ? grant.refreshToken : undefined);
        if (!refreshToken || result.token_type.toLowerCase() !== 'bearer')
            throw new ConnectorError('unavailable');
        return {
            accessToken: result.access_token,
            refreshToken,
            expiresAt: this.runtime.now() + result.expires_in * 1000
        };
    }

    private async get(
        service: 'calendar' | 'gmail',
        resource: readonly string[],
        params: Record<string, unknown>,
        signal?: AbortSignal
    ) {
        const { calendarId, userId, id, ...query } = params;
        const segment = (value: unknown) => {
            if (typeof value !== 'string' || !value || value === '.' || value === '..')
                throw new ConnectorError('unavailable');
            return encodeURIComponent(value);
        };
        let url: URL;
        if (service === 'calendar') {
            const calendar = segment(calendarId);
            const path =
                resource[0] === 'calendarList'
                    ? `users/me/calendarList/${calendar}`
                    : `calendars/${calendar}/events`;
            url = new URL(path, 'https://www.googleapis.com/calendar/v3/');
        } else {
            const endpoint = resource.length === 1 ? 'profile' : 'messages';
            const message = id === undefined ? '' : `/${segment(id)}`;
            url = new URL(
                `users/${segment(userId)}/${endpoint}${message}`,
                'https://gmail.googleapis.com/gmail/v1/'
            );
        }
        for (const [key, value] of Object.entries(query)) {
            for (const entry of Array.isArray(value) ? value : [value])
                url.searchParams.append(key, String(entry));
        }
        const response = await this.runtime.request(
            url,
            { method: 'GET', headers: { authorization: `Bearer ${this.accessToken}` } },
            signal
        );
        if (response.status !== 200) throw httpFailure(response.status);
        return response.body;
    }

    private async run(
        service: 'calendar' | 'gmail',
        resource: readonly string[],
        method: 'get' | 'list' | 'getProfile',
        params: Record<string, unknown>,
        signal?: AbortSignal
    ): Promise<unknown> {
        throwIfCancelled(signal);
        try {
            if (this.accessToken) return await this.get(service, resource, params, signal);
            const value = await this.runtime.runGws(
                [service, ...resource, method, '--params', JSON.stringify(params)],
                signal
            );
            throwIfCancelled(signal);
            return value;
        } catch (error) {
            throwIfCancelled(signal);
            if (error instanceof ConnectorError) throw error;
            throw new ConnectorError('unavailable');
        }
    }

    async identify(
        operations: ConnectorOperation[],
        signal?: AbortSignal
    ): Promise<Pick<GoogleAccount, 'calendarId' | 'mailAddress'>> {
        const identity: Pick<GoogleAccount, 'calendarId' | 'mailAddress'> = {};
        if (operations.includes('calendar')) {
            const result = await this.run(
                'calendar',
                ['calendarList'],
                'get',
                { calendarId: 'primary', fields: 'id' },
                signal
            );
            identity.calendarId = providerData(primaryCalendar, result).id;
        }
        if (operations.includes('mail')) {
            const result = await this.run(
                'gmail',
                ['users'],
                'getProfile',
                { userId: 'me', fields: 'emailAddress' },
                signal
            );
            identity.mailAddress = providerData(gmailProfile, result).emailAddress.toLowerCase();
        }
        return identity;
    }

    private async assertIdentity(
        account: GoogleAccount,
        operation: ConnectorOperation,
        signal?: AbortSignal
    ): Promise<void> {
        const identity = await this.identify([operation], signal);
        if (
            operation === 'calendar'
                ? identity.calendarId !== account.calendarId
                : identity.mailAddress !== account.mailAddress
        ) {
            throw new ConnectorError('revoked');
        }
    }

    async calendar(
        account: GoogleAccount,
        window: CalendarWindow,
        signal?: AbortSignal,
        limit = MAX_CALENDAR_EVENTS
    ): Promise<{ events: CalendarEvent[]; complete: boolean }> {
        await this.assertIdentity(account, 'calendar', signal);
        const result = await this.run(
            'calendar',
            ['events'],
            'list',
            {
                calendarId: account.calendarId,
                timeMin: window.from,
                timeMax: window.to,
                singleEvents: true,
                showDeleted: false,
                orderBy: 'startTime',
                maxResults: limit,
                fields: 'items(id,summary,status,start,end),nextPageToken,timeZone'
            },
            signal
        );
        const page = providerData(events, result);
        const normalized = page.items
            .filter((item) => item.status !== 'cancelled')
            .map((item): CalendarEvent => {
                if (!item.start || !item.end) throw new ConnectorError('unavailable');
                const common = {
                    provider: account.provider,
                    accountId: account.id,
                    id: item.id,
                    title: displayText(item.summary) || 'Untitled event',
                    sourceTimeZone: item.start.timeZone ?? page.timeZone
                };
                if ('date' in item.start && 'date' in item.end && item.end.date > item.start.date) {
                    return { ...common, start: item.start.date, end: item.end.date, allDay: true };
                }
                if (
                    'dateTime' in item.start &&
                    'dateTime' in item.end &&
                    Date.parse(item.end.dateTime) >= Date.parse(item.start.dateTime)
                ) {
                    return {
                        ...common,
                        start: new Date(item.start.dateTime).toISOString(),
                        end: new Date(item.end.dateTime).toISOString(),
                        allDay: false
                    };
                }
                throw new ConnectorError('unavailable');
            });
        await this.assertIdentity(account, 'calendar', signal);
        return {
            events: normalized.filter((event) => eventOverlapsWindow(event, window)),
            complete: !page.nextPageToken
        };
    }

    private async inbox(
        account: GoogleAccount,
        limit: number,
        signal?: AbortSignal,
        unread = false
    ) {
        return providerData(
            messages,
            await this.run(
                'gmail',
                ['users', 'messages'],
                'list',
                {
                    userId: account.mailAddress,
                    labelIds: unread ? ['INBOX', 'UNREAD'] : ['INBOX'],
                    maxResults: limit,
                    fields: 'messages(id),nextPageToken,resultSizeEstimate'
                },
                signal
            )
        );
    }

    async checkMail(account: GoogleAccount, signal?: AbortSignal): Promise<void> {
        await this.assertIdentity(account, 'mail', signal);
        await this.inbox(account, 1, signal);
        await this.assertIdentity(account, 'mail', signal);
    }

    // gmail.metadata forbids q. Inspect dates and labels only on a single bounded
    // page before requesting headers, then recheck membership on the actual read.
    private async candidates(
        account: GoogleAccount,
        ids: string[],
        filter: InboxFilter,
        signal?: AbortSignal
    ) {
        const matches: z.infer<typeof envelope>[] = [];
        let complete = true;
        for (let i = 0; i < ids.length; i += 4) {
            const batch = await Promise.all(
                ids.slice(i, i + 4).map(async (messageId) => {
                    const result = await this.run(
                        'gmail',
                        ['users', 'messages'],
                        'get',
                        {
                            userId: account.mailAddress,
                            id: messageId,
                            format: 'metadata',
                            fields: 'id,internalDate,labelIds'
                        },
                        signal
                    );
                    const item = providerData(envelope, result);
                    if (messageId !== item.id) throw new ConnectorError('unavailable');
                    return item;
                })
            );
            for (const item of batch) {
                if (!item.labelIds) complete = false;
                if (inboxMatch(item, filter)) matches.push(item);
            }
        }
        matches.sort((a, b) => Number(b.internalDate) - Number(a.internalDate));
        return {
            ids: matches.slice(0, filter.limit).map(({ id }) => id),
            complete: complete && matches.length <= filter.limit
        };
    }

    async mail(
        account: GoogleAccount,
        filter: MailFilter,
        signal?: AbortSignal
    ): Promise<{ messages: MailHeader[]; complete: boolean }> {
        await this.assertIdentity(account, 'mail', signal);
        // Yesterday may be behind today's arrivals; never paginate to reach it.
        const limit =
            'period' in filter && filter.period !== 'yesterday' ? filter.limit : MAX_MAIL_HEADERS;
        const page = await this.inbox(account, limit, signal, 'unread' in filter && filter.unread);
        const listed = [...new Set(page.messages?.map((entry) => entry.id))];
        const selection =
            'fromAddress' in filter
                ? { ids: listed, complete: true }
                : await this.candidates(account, listed.slice(0, limit), filter, signal);
        const { ids } = selection;
        const matches: MailHeader[] = [];
        let complete = !page.nextPageToken && listed.length <= limit && selection.complete;
        for (let i = 0; i < ids.length; i += 4) {
            const batch = await Promise.all(
                ids.slice(i, i + 4).map(async (messageId) => {
                    const result = await this.run(
                        'gmail',
                        ['users', 'messages'],
                        'get',
                        {
                            userId: account.mailAddress,
                            id: messageId,
                            format: 'metadata',
                            metadataHeaders: ['From', 'Subject'],
                            fields:
                                'fromAddress' in filter
                                    ? 'id,threadId,internalDate,payload(headers(name,value))'
                                    : 'id,threadId,internalDate,labelIds,payload(headers(name,value))'
                        },
                        signal
                    );
                    const item = providerData(metadata, result);
                    if (messageId !== item.id) throw new ConnectorError('unavailable');
                    return item;
                })
            );
            for (const item of batch) {
                const receivedAt = new Date(Number(item.internalDate)).toISOString();
                if ('fromAddress' in filter) {
                    if (receivedAt < filter.receivedAfter) continue;
                } else if (!inboxMatch(item, filter)) {
                    complete = false;
                    continue;
                }
                const fromHeaders = item.payload.headers.filter(
                    ({ name }) => name.toLowerCase() === 'from'
                );
                const fromAddress =
                    fromHeaders.length === 1 ? mailFrom(fromHeaders[0].value) : undefined;
                if (!fromAddress) {
                    complete = false;
                    continue;
                }
                if (!('fromAddress' in filter) || fromAddress === filter.fromAddress) {
                    matches.push({
                        accountId: account.id,
                        provider: account.provider,
                        id: item.id,
                        conversationId: item.threadId,
                        fromAddress,
                        receivedAt,
                        subject: displayText(
                            item.payload.headers.find(
                                ({ name }) => name.toLowerCase() === 'subject'
                            )?.value
                        )
                    });
                }
            }
        }
        await this.assertIdentity(account, 'mail', signal);
        matches.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
        return { messages: matches, complete };
    }
}

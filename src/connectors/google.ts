import { z } from 'zod';

import { type GoogleAccount } from './store.js';
import { type ConnectorRuntime, throwIfCancelled } from './transport.js';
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
    type MailHeader
} from './types.js';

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
const metadata = z.object({
    id,
    threadId: id.optional(),
    internalDate: z.string().regex(/^\d{1,15}$/),
    payload: z.object({
        headers: z.array(z.object({ name: z.string(), value: z.string() })).max(8)
    })
});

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
    constructor(private readonly runtime: ConnectorRuntime) {}

    private async run(
        service: 'calendar' | 'gmail',
        resource: readonly string[],
        method: 'get' | 'list' | 'getProfile',
        params: Record<string, unknown>,
        signal?: AbortSignal
    ): Promise<unknown> {
        throwIfCancelled(signal);
        try {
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

    private async inbox(account: GoogleAccount, limit: number, signal?: AbortSignal) {
        return providerData(
            messages,
            await this.run(
                'gmail',
                ['users', 'messages'],
                'list',
                {
                    userId: account.mailAddress,
                    labelIds: ['INBOX'],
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

    async mail(
        account: GoogleAccount,
        sender: string,
        receivedAfter: string,
        signal?: AbortSignal
    ): Promise<{ messages: MailHeader[]; complete: boolean }> {
        await this.assertIdentity(account, 'mail', signal);
        const page = await this.inbox(account, MAX_MAIL_HEADERS, signal);
        const ids = [...new Set(page.messages?.map((entry) => entry.id))];
        const matches: MailHeader[] = [];
        let complete = !page.nextPageToken;
        // gmail.metadata does not allow the Gmail search query parameter. Scan one bounded inbox page.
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
                            fields: 'id,threadId,internalDate,payload(headers(name,value))'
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
                if (receivedAt < receivedAfter) continue;
                const fromHeaders = item.payload.headers.filter(
                    ({ name }) => name.toLowerCase() === 'from'
                );
                const fromAddress =
                    fromHeaders.length === 1 ? mailFrom(fromHeaders[0].value) : undefined;
                if (!fromAddress) {
                    complete = false;
                    continue;
                }
                if (fromAddress === sender) {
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

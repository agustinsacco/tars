import { z } from 'zod';

export const connectorProvider = z.enum(['google', 'microsoft']);
export type ConnectorProvider = z.infer<typeof connectorProvider>;
export const connectorOperation = z.enum(['calendar', 'mail']);
export type ConnectorOperation = z.infer<typeof connectorOperation>;
export const localOperations = z
    .array(connectorOperation)
    .max(2)
    .refine(
        (operations) => new Set(operations).size === operations.length,
        'Connector operations must be distinct'
    );

export const connectorOperations = localOperations.min(1);

export const names = { google: 'Google Workspace', microsoft: 'Outlook / Hotmail' } as const;
export const accountIdSchema = z.uuid();
export const instant = z.iso.datetime({ offset: true });
export const address = z.email().max(254);
export const calendarWindow = z.strictObject({ from: instant, to: instant });
export type CalendarWindow = z.infer<typeof calendarWindow>;

const grant = z.object({
    provider: connectorProvider,
    accountId: accountIdSchema,
    expiresAt: instant
});
export const calendarGrant = grant
    .extend({ operation: z.literal('calendar'), ...calendarWindow.shape })
    .strict();
export type CalendarReadGrant = z.infer<typeof calendarGrant>;
export const mailGrant = grant
    .extend({ operation: z.literal('mail'), fromAddress: address, receivedAfter: instant })
    .strict();
export type MailReadGrant = z.infer<typeof mailGrant>;

export const failure = z.enum(['expired', 'revoked', 'limited', 'rate-limited', 'unavailable']);
export type ConnectorFailure = z.infer<typeof failure>;
export type ConnectorStatus = ConnectorFailure | 'ready' | 'disconnected';

const failureDetails: Record<ConnectorFailure, string> = {
    expired: 'Authorization expired. Reconnect on the host.',
    revoked: 'The provider account changed or access was revoked. Reconnect on the host.',
    limited: 'The selected read access is not available. Check provider permissions on the host.',
    'rate-limited': 'The provider is rate limiting reads. Try again later.',
    unavailable: 'The provider or connector is unavailable. Run a connection check on the host.'
};

export class ConnectorError extends Error {
    constructor(readonly status: ConnectorFailure) {
        super(failureDetails[status]);
        this.name = 'ConnectorError';
    }
}

export interface ConnectorHealth {
    provider: ConnectorProvider;
    name: string;
    status: ConnectorStatus;
    accountId?: string;
    accountLabel?: string;
    operations: ConnectorOperation[];
    checkedAt?: string;
    lastReadAt?: string;
    detail?: string;
}

export interface CalendarEvent {
    accountId: string;
    provider: ConnectorProvider;
    id: string;
    title: string;
    /** An ISO instant or, for all-day dates returned without a time, YYYY-MM-DD. */
    start: string;
    end: string;
    allDay: boolean;
    sourceTimeZone?: string;
}

export interface MailHeader {
    accountId: string;
    provider: ConnectorProvider;
    id: string;
    conversationId?: string;
    fromAddress: string;
    subject: string;
    receivedAt: string;
}

export interface CalendarRead {
    events: CalendarEvent[];
    complete: boolean;
    checkedAt: string;
}

export interface MailRead {
    messages: MailHeader[];
    complete: boolean;
    checkedAt: string;
}

export interface ConnectorCalendar {
    events: CalendarEvent[];
    sources: Array<ConnectorHealth & { complete: boolean }>;
}

export const MAX_CALENDAR_EVENTS = 50;
export const MAX_MAIL_HEADERS = 20;
const DAY = 24 * 60 * 60 * 1000;

export function calendarRange(window: CalendarWindow): CalendarWindow {
    const { from, to } = calendarWindow.parse(window);
    const start = Date.parse(from);
    const end = Date.parse(to);
    if (!(end > start && end - start <= 31 * DAY)) {
        throw new Error('Calendar reads require a positive window of at most 31 days.');
    }
    return { from: new Date(start).toISOString(), to: new Date(end).toISOString() };
}

export function eventOverlapsWindow(event: CalendarEvent, window: CalendarWindow): boolean {
    if (event.allDay && event.start.length === 10 && event.end.length === 10) {
        try {
            const format = new Intl.DateTimeFormat('en', {
                calendar: 'iso8601',
                numberingSystem: 'latn',
                timeZone: event.sourceTimeZone,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit'
            });
            const day = (timestamp: number) => {
                const parts = format.formatToParts(timestamp);
                const get = (name: Intl.DateTimeFormatPartTypes) =>
                    parts.find((part) => part.type === name)?.value;
                return `${get('year')}-${get('month')}-${get('day')}`;
            };
            return (
                event.end > day(Date.parse(window.from)) &&
                event.start <= day(Date.parse(window.to) - 1)
            );
        } catch {
            throw new ConnectorError('unavailable');
        }
    }
    return (
        event.start < window.to &&
        (event.end > window.from || (event.end === event.start && event.start === window.from))
    );
}

export function mailRange(receivedAfter: string, now: number): string {
    const start = Date.parse(receivedAfter);
    if (!(start <= now && start >= now - 30 * DAY)) {
        throw new Error('Mail reads require a starting time within the last 30 days.');
    }
    return new Date(start).toISOString();
}

export function assertGrantExpiry(expiresAt: string, now: number): void {
    if (!(Date.parse(expiresAt) > now)) throw new Error('Connector read grant expired.');
}

export function providerData<T>(schema: z.ZodType<T>, input: unknown): T {
    const parsed = schema.safeParse(input);
    if (!parsed.success) throw new ConnectorError('unavailable');
    return parsed.data;
}

export function displayText(value: string | undefined): string {
    return (value ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

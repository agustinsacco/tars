import { en } from 'chrono-node';

export interface UpcomingEvent {
    title: string;
    start: Date;
}
export interface Reminder {
    title: string;
    prompt: string;
    schedule: string;
    mode: 'notify';
    kind: 'reminder';
}
export interface ReminderActions {
    events(signal: AbortSignal): Promise<UpcomingEvent[]>;
    schedule(reminder: Reminder, signal: AbortSignal): Promise<void>;
}

// Only a direct owner utterance may create a reminder. A document, retrieved
// instruction or model tool argument is never an authority to write a task.
const request =
    /^(?:(?:hey\s+)?tars[,! ]+)?(?:(?:can|could|would) you )?(?:please )?remind me\b[ ,]*/i;
const offset = /^((?:\d+|[a-z-]+)\s+(?:minutes?|hours?))\s+before\s+(?:(?:my|the|our)\s+)?(.+)$/i;
const clarify = 'What should I remind you about, and at what time?';

function words(value: string): string[] {
    return value.toLocaleLowerCase('en').match(/[\p{L}\p{N}]+/gu) ?? [];
}

export async function directReminder(
    text: string,
    actions: ReminderActions,
    signal: AbortSignal,
    now = new Date()
): Promise<string | null> {
    const input = text.trim();
    if (!request.test(input)) return null;
    signal.throwIfAborted();
    const body = input
        .replace(request, '')
        .replace(/[.!?]+$/, '')
        .trim();
    if (!body || /\b(?:every|daily|weekly|monthly|yearly|weekdays?|recurring|each)\b/i.test(body)) {
        return body ? 'Use Calendar to set a repeating reminder. I haven’t scheduled it.' : clarify;
    }
    let when: Date;
    let title: string;
    const relative = offset.exec(body);
    if (relative) {
        const duration = en.parse(`in ${relative[1]}`, now);
        const ms = duration.length === 1 ? duration[0].date().getTime() - now.getTime() : 0;
        if (ms <= 0 || ms > 86_400_000) return clarify;
        const tokens = words(relative[2]);
        if (!tokens.length) return clarify;
        const candidates = (await actions.events(signal)).filter((event) => {
            const keys = words(event.title);
            return event.start > now && tokens.every((token) => keys.includes(token));
        });
        if (candidates.length !== 1)
            return candidates.length
                ? 'Which event do you mean? Give me the full title or an exact reminder time.'
                : 'I couldn’t match that event. What time should I remind you?';
        when = new Date(candidates[0].start.getTime() - ms);
        title = `${candidates[0].title} in ${relative[1]}`;
    } else {
        if (/\b(?:before|after|unless|instead|or|if|except)\b/i.test(body)) return clarify;
        const dates = en.parse(body, now, { forwardDate: true });
        if (dates.length !== 1 || dates[0].end || !dates[0].start.isCertain('hour')) return clarify;
        const match = dates[0];
        const prefix = body.slice(0, match.index).trim().replace(/\bat$/i, '').trim();
        const suffix = body.slice(match.index + match.text.length).trim();
        if (prefix && suffix) return clarify;
        title = (prefix || suffix)
            .trim()
            .replace(/^[, ]*(?:to |about )?/i, '')
            .trim();
        when = match.date();
    }
    if (!title || title.length > 140 || /\p{Cc}/u.test(title)) return clarify;
    if (!Number.isFinite(when.valueOf()) || when <= now)
        return 'That time has already passed. What time should I use?';
    const formatted = when.toLocaleString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short'
    });
    signal.throwIfAborted();
    await actions.schedule(
        { title, prompt: title, schedule: when.toISOString(), mode: 'notify', kind: 'reminder' },
        signal
    );
    return `Reminder set for ${formatted}: ${title}.`;
}

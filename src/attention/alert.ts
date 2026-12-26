import { z } from 'zod';
import { DLPService } from '../utils/dlp-service.js';

/** What Pulse and scheduled tasks return when they have something for the owner. */
export const AlertFields = z.object({
    headline: z.string().trim().min(1),
    // Some models write one string instead of a list.
    points: z
        .preprocess(
            (value) => (typeof value === 'string' ? value.split('\n') : (value ?? [])),
            z.array(z.string())
        )
        .default([]),
    action: z.string().nullish(),
    details: z.string().nullish()
});
export interface AlertInput {
    readonly headline: string;
    readonly points?: readonly string[];
    readonly action?: string | null;
    readonly details?: string | null;
}

export interface Alert {
    /** The news itself. It is also the title in Inbox. */
    readonly title: string;
    /** Short lines, what to do, and the longer report when there is one. */
    readonly detail: string;
}

export const MAX_POINTS = 3;
const HEADLINE_CHARS = 120;
const LINE_CHARS = 220;
const DETAIL_CHARS = 7_000;
/** A Markdown rule. What follows it stays in Inbox and is not sent as a message. */
const REPORT = '\n\n---\n\n';

/** One layout and one length for everything TARS sends on its own. */
export const ALERT_RULES = [
    'Alert fields:',
    '- "headline": the news in one plain sentence of 12 words or fewer.',
    '- "points": 0 to 3 short facts that support it, one sentence each. Do not repeat the headline.',
    '- "action": what the owner has to do. Leave it out when there is nothing to do.',
    '- "details": a longer Markdown report. Only when you were asked for a report. It goes to Inbox.',
    'Write them the way you talk to the owner in Chat: your usual tone, reply length and language. No Markdown in headline, points or action.'
].join('\n');

const oneLine = (text: string): string =>
    DLPService.scrubTextOrJson(text)
        .replace(/^\s*(?:[-*•–]|\d+[.)]|#{1,6})\s+/u, '')
        .replace(/\*\*|__|`/gu, '')
        .replace(/\s+/gu, ' ')
        .trim();

function clip(text: string, max: number): string {
    if (text.length <= max) return text;
    const cut = text.slice(0, max - 1);
    const space = cut.lastIndexOf(' ');
    return `${cut.slice(0, space > max / 2 ? space : cut.length).replace(/[\s,;:.–-]+$/u, '')}…`;
}

/**
 * Applies the layout to whatever the model wrote, so a long answer can't become a wall of text, and
 * removes credentials.
 */
export function buildAlert(input: AlertInput, source?: string): Alert {
    const fields = AlertFields.parse(input);
    const title = clip(oneLine(fields.headline).replace(/\.$/u, ''), HEADLINE_CHARS);
    const all = fields.points.map(oneLine).filter(Boolean);
    const points = all.slice(0, MAX_POINTS).map((point) => clip(point, LINE_CHARS));
    const action = oneLine(fields.action ?? '');
    // Nothing the model found is lost: what does not fit moves to the report.
    const shortened = all.length > MAX_POINTS || all.some((point) => point.length > LINE_CHARS);
    const report = [
        shortened && all.map((point) => `- ${point}`).join('\n'),
        DLPService.scrubTextOrJson(fields.details ?? '')
    ]
        .filter(Boolean)
        .join('\n\n')
        .trim();
    const label = source && oneLine(source);
    const footer = [
        label && !title.toLowerCase().includes(label.toLowerCase()) && label,
        report && 'Full report in Inbox'
    ]
        .filter(Boolean)
        .join(' · ');
    const brief = [
        points.map((point) => `- ${point}`).join('\n'),
        action && `**Next:** ${clip(action, LINE_CHARS)}`,
        footer && `_${footer}_`
    ]
        .filter(Boolean)
        .join('\n\n');
    return {
        title,
        detail: (report ? `${brief}${REPORT}${report}` : brief).slice(0, DETAIL_CHARS)
    };
}

const sentences = (text: string): string[] =>
    [...new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(text)].map(
        ({ segment }) => segment
    );

/** The same layout for plain text: a reminder, a failure, or an answer without the fields. */
export function alertFromText(text: string, title?: string): Alert {
    const lines = text
        .split('\n')
        .map(oneLine)
        .filter((line) => line && !/^-{3,}$/u.test(line));
    const parts = lines.length > 1 ? lines : sentences(lines[0] ?? '').map(oneLine);
    const all = parts.filter(Boolean);
    const [first = 'Update', ...rest] = all;
    const points = title === undefined ? rest : all.filter((part) => part !== oneLine(title));
    const fits = points.length <= MAX_POINTS && points.every((point) => point.length <= LINE_CHARS);
    return buildAlert({
        headline: title ?? first,
        points: points.slice(0, MAX_POINTS).map((point) => clip(point, LINE_CHARS)),
        ...(!fits && { details: text.trim() })
    });
}

/** What is sent as a message: everything before the report. */
export function alertMessage({ title, detail }: Alert): string {
    const [brief] = detail.split(REPORT);
    return `**${title}**${brief ? `\n\n${brief}` : ''}`;
}

/** What TARS remembers having sent, with the report, so it can answer questions about it. */
export function alertRecord({ title, detail }: Alert): string {
    return `**${title}**${detail ? `\n\n${detail}` : ''}`;
}

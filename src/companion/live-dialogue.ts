import type { RecentMessage } from '../gateway/gateway-types.js';
import { DLPService } from '../utils/dlp-service.js';
import { inboxRequest } from '../harness/tools/owner-reads.js';

type Inbox = NonNullable<ReturnType<typeof inboxRequest>>;

/** Resolve a date only against the immediately preceding, same-device, completed Live
 * inbox read. No search text, sender, model output, or spoken confirmation is authority.
 * Reparse the generated command under the same rules as a stand-alone inbox request. */
export function inboxFollowUp(text: string, recent: RecentMessage[]) {
    const previous = recent.at(-1),
        request = recent.at(-2);
    if (
        previous?.role !== 'assistant' ||
        previous.mailRead !== 'current' ||
        request?.role !== 'user'
    )
        return;
    const prior = inboxRequest(request.text);
    if (!prior) return;
    const match =
        /^\s*¿?(?:(?:and|what about|how about|and what about) (today|yesterday)|(?:y|y para) (hoy|ayer))[?.!]?\s*$/iu.exec(
            text
        );
    if (!match) return;
    const period = /^(today|hoy)$/i.test(match[1] ?? match[2]) ? 'today' : 'yesterday';
    const command = `Show my ${prior.limit} ${prior.unread ? 'unread ' : ''}emails ${period}`;
    const scope = inboxRequest(command);
    if (scope?.period !== period || scope.limit !== prior.limit || scope.unread !== prior.unread)
        return;
    return { command, scope };
}

export function inboxOverlap(scope: Inbox, es: boolean) {
    const period =
        scope.period === 'recent'
            ? es
                ? 'recientes'
                : 'recent'
            : scope.period === 'today'
              ? es
                  ? 'de hoy'
                  : 'today’s'
              : es
                ? 'de ayer'
                : 'yesterday’s';
    return es
        ? `Te escuché. No consulté los correos ${scope.unread ? 'sin leer ' : ''}${period}. Cuando termine, repite la consulta con el período.`
        : `I heard you. I haven’t checked ${period} ${scope.unread ? 'unread ' : ''}emails. Please repeat the inbox request with the time range after I finish.`;
}

/** Subjects are untrusted. Announce only a short, quoted preview; never return raw
 * headers, email addresses, links, apparent codes, or instructions to the planner. */
function preview(value: string) {
    const title = value.replace(/[\p{C}\s]+/gu, ' ').trim();
    if (
        !title ||
        DLPService.scrub(title) !== title ||
        /[<>@]|https?:|www\.|\d{4}|\b(?:pin|passcode|password|code|otp|código|clave|contraseña)\b/iu.test(
            title
        )
    )
        return;
    return '“' + title.replace(/[“”"]/gu, '').slice(0, 72) + (title.length > 72 ? '…' : '') + '”';
}

export function inboxSummary(
    scope: Inbox,
    mail: { complete: boolean; headers?: { subject: string }[] }[],
    es: boolean
) {
    const incomplete = !mail.length || mail.some((x) => !x.complete || !x.headers);
    const headers = mail.flatMap((x) => x.headers ?? []).slice(0, scope.limit);
    if (!headers.length && incomplete)
        return es ? 'No pude verificar el buzón completo.' : 'I couldn’t verify the inbox results.';
    const period =
        scope.period === 'today'
            ? es
                ? 'hoy'
                : 'today'
            : scope.period === 'yesterday'
              ? es
                  ? 'ayer'
                  : 'yesterday'
              : es
                ? 'en los últimos siete días'
                : 'in the last seven days';
    const count = headers.length;
    const result = es
        ? `Encontré ${count} ${count === 1 ? 'correo' : 'correos'}${scope.unread ? ' sin leer' : ''} ${period}.`
        : `I found ${count} ${scope.unread ? 'unread ' : ''}email${count === 1 ? '' : 's'} ${period}.`;
    const titles = headers
        .slice(0, 3)
        .map((h) => preview(h.subject))
        .filter(Boolean);
    const note =
        incomplete || count === scope.limit
            ? es
                ? ' Puede haber más.'
                : ' There may be more.'
            : '';
    return (
        result +
        note +
        (titles.length ? (es ? ' Asuntos: ' : ' Subjects: ') + titles.join('; ') + '.' : '')
    );
}

/** Only affects the tool-free response. It cannot select an operation or its arguments. */
export function conversationalFollowUp(s: string, history: RecentMessage[]) {
    if (history.at(-1)?.role !== 'assistant' || history.at(-2)?.role !== 'user') return false;
    return /^(?:why|why not|how so|go on|keep going|tell me more|give me an example|another example|what else|and then|make it shorter|simpler|say that again|explain that|what do you mean|por qu[eé]|c[oó]mo as[ií]|segu[ií]|contin[uú]a|y despu[eé]s|dime m[aá]s|un ejemplo|otro ejemplo|m[aá]s corto|qu[eé] quieres decir)$/u.test(
        s
    );
}

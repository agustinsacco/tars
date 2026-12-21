import type { AgentTool } from '@earendil-works/pi-agent-core';
import { z } from 'zod';
import type { LiveTurn } from '../gateway/gateway-types.js';
import { voiceAnswer, voiceRoute } from '../realtime/engine.js';
import { DLPService } from '../utils/dlp-service.js';
import { conversationStyle, profile } from './preferences.js';
import { coreTools, initialCoreRead } from './core-tools.js';

// The model can suggest where to reason. It cannot authorize a read, choose its
// arguments, create an effect or supply the result of an operation.
type Lookup =
    | { name: 'list_workers' | 'list_skills'; args: Record<string, never> }
    | { name: 'upcoming_calendar'; args: { days: number }; tomorrow: boolean }
    | { name: 'search_memory'; args: { query: string } }
    | { name: 'read_mail_headers'; args: { fromAddress: string } };
const negative =
    /\b(?:no|not|never|without|wait|stop|forget|ignore|instead|except|unless|actually|sorry|don't|dont|do not|nunca|sin|espera|olvida|mejor|perd[oó]n)\b/iu;
const writes =
    /\b(?:add|save|delete|cancel|move|postpone|reschedule|edit|change|update|send|draft|book|create|schedule (?:a|an|my|the)|remind me|remember (?:that|this)|restart|enable|disable|buy|install|remove|invite|notify|publish|run (?:a|the)|env[ií]a|cancela|borra|guarda|programa|recu[eé]rdame|cambia)\b/iu;
const sensitive =
    /\b(?:calendar|agenda|meetings?|reminders?|appointments?|schedule[ds]?|events?|skills?|workers?|jobs?|mail|e-?mails?|messages?|inbox|memory|remember|calendario|reuni[oó]n|reuniones|citas?|trabajadores|habilidades|correo|recuerdas?)\b/iu;
const personalClaim =
    /\b(?:i(?:'ve| have| just)? (?:checked|found|scheduled|cancelled|canceled|sent|saved|deleted|updated|booked|read|remember|confirmed|set|called|ran|started|completed|created|changed|added|will)|i'll|you (?:have|are scheduled)|your (?:calendar|appointments?|meetings?|reminders?|email|workers?|skills?)|(?:was|were|is|are|been|now|just|already) (?:now |just |already )?(?:scheduled|cancelled|canceled|sent|saved|deleted|updated|booked|confirmed|set up|created|changed|added|delivered|completed|rescheduled)|(?:se ha|se han|he) (?:enviado|programado|cancelado|guardado|añadido)|done|successfully|he (?:enviado|guardado|comprobado)|tienes (?:una?|dos)|tu (?:agenda|calendario))\b/iu;
const clean = (s: string) =>
    s
        .normalize('NFKC')
        .replaceAll('’', "'")
        .toLowerCase()
        .replace(/[¿¡?!.,;:]/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim();
const spanish = (s: string) =>
    /[¿¡ñ]|\b(?:qué|cuántos|tengo|agenda de|trabajadores|calendario|mañana|hoy|hola|reuniones|dime|muéstrame|habilidades|recuerdas)\b/iu.test(
        s
    );

/** Match the whole clause, not a keyword embedded in a story, quote or instruction.
 * No implicit grants from a previous message. Ambiguous/multiple days need clarification. */
export function liveLookup(text: string): Lookup | undefined {
    const s = clean(text);
    if (writes.test(s) || s.length > 300) return;
    // A narrowly scoped correction can change a day, never the authorized source.
    const correction =
        /^(.+ (?:today|tomorrow)) (?:(?:actually |sorry )(?:i meant |make that |i mean )?|i meant |make that |i mean )(today|tomorrow)$/u.exec(
            s
        );
    if (correction) {
        const first = liveLookup(correction[1]);
        if (first?.name !== 'upcoming_calendar') return;
        const tomorrow = correction[2] === 'tomorrow';
        return { name: 'upcoming_calendar', args: { days: tomorrow ? 3 : 2 }, tomorrow };
    }
    if (negative.test(s)) return;
    const read = initialCoreRead(text, false);
    if (read?.name === 'read_mail_headers') return read;
    const q = s.replace(
        /^(?:(?:can|could|would) you |please |por favor |puedes |tell me |dime ){1,3}/u,
        ''
    );
    if (
        /^(?:(?:how many|which|what|list|show|check|count|are there)(?: me)?(?: my| the| any)?(?: active| running| background)? workers?(?: are)?(?: currently)?(?: active| running| online| there)?(?: right now| now)?|(?:cuántos|cuantos|qué|que|lista|muestra)(?: los)? trabajadores(?: están| estan| hay)?(?: activos| en ejecución| trabajando)?)$/.test(
            q
        )
    )
        return { name: 'list_workers', args: {} };
    if (
        /^(?:(?:what|which|list|show|check)(?: me)?(?: my| your| the)?(?: installed| available)? skills(?: do you have| are| have you got)?(?: available| installed)?|(?:qué|que|lista|muestra)(?: las)? habilidades(?: tienes| instaladas)?)$/.test(
            q
        )
    )
        return { name: 'list_skills', args: {} };
    const memory =
        /^(?:what (?:do you |can you )?remember about|search (?:my |your )?memory for|qué recuerdas de|que recuerdas de) (.{2,140})$/u.exec(
            q
        );
    if (memory && !/\b(and|then|or|y|después)\b/u.test(memory[1]))
        return { name: 'search_memory', args: { query: memory[1] } };
    const calendar =
        /^(?:(?:what(?:'s| is)? (?:on|in)|what(?:'s| is)?|which|show|list|read|check|do i have|are there|how many|when (?:is|are)|what does)(?: me)?(?: on| in)?(?: my| the| any| i have| my next)?(?: upcoming)? (?:calendar|schedule|agenda|meetings?|appointments?|events?|reminders?|anything scheduled)(?: do i have| are there| look like| left)?(?: for| on)?|(?:qué|que) (?:hay en mi (?:agenda|calendario)|tengo en mi (?:agenda|calendario)|(?:reuniones|citas|eventos) tengo)(?: para)?|tengo (?:alguna reunión|reuniones|citas|algo)(?: para)?) (today|tomorrow|hoy|mañana)$/u.exec(
            q
        );
    if (calendar) {
        const tomorrow = ['tomorrow', 'mañana'].includes(calendar[1]);
        return { name: 'upcoming_calendar', args: { days: tomorrow ? 3 : 2 }, tomorrow };
    }
    return;
}

const slot = z.object({ title: z.string(), start: z.string(), allDay: z.boolean().optional() });
const calendarData = z.object({
    reminders: z.array(z.object({ title: z.string(), nextRun: z.string() })),
    remindersTruncated: z.boolean(),
    connected: z.object({
        sources: z.array(z.object({ complete: z.boolean() })),
        events: z.array(slot),
        truncated: z.boolean()
    })
});
function summarize(lookup: Lookup, data: unknown, es: boolean) {
    switch (lookup.name) {
        case 'list_workers': {
            const { workers } = z
                .object({ workers: z.array(z.object({ state: z.string() })) })
                .parse(data);
            const running = workers.filter((x) => x.state === 'running').length;
            return es
                ? `Trabajadores de TARS en ejecución: ${running}.`
                : `${running} TARS worker${running === 1 ? ' is' : 's are'} running.`;
        }
        case 'list_skills': {
            const { skills, truncated } = z
                .object({ skills: z.array(z.object({ name: z.string() })), truncated: z.boolean() })
                .parse(data);
            if (!skills.length)
                return es ? 'No hay habilidades visibles.' : 'I found no visible skills.';
            return `${es ? 'Habilidades visibles' : 'Visible skills'}: ${skills
                .slice(0, 5)
                .map((x) => x.name)
                .join(', ')}${skills.length > 5 || truncated ? '…' : '.'}`;
        }
        case 'search_memory': {
            const { memories } = z
                .object({ memories: z.array(z.object({ value: z.string() })) })
                .parse(data);
            return memories.length
                ? `${es ? 'Memoria relacionada' : 'Related memory'}: “${memories[0].value.slice(0, 260)}”`
                : es
                  ? 'No encontré un recuerdo relacionado.'
                  : 'I found no matching memory.';
        }
        case 'read_mail_headers': {
            if (
                z
                    .object({ mail: z.literal('No connected mailbox is ready for mail reads.') })
                    .safeParse(data).success
            )
                return 'No connected mailbox is ready for mail reads.';
            const { mail } = z
                .object({
                    mail: z.array(
                        z.object({
                            complete: z.boolean(),
                            headers: z.array(z.object({ subject: z.string() })).optional()
                        })
                    )
                })
                .parse(data);
            const count = mail.flatMap((x) => x.headers ?? []).length;
            return `I found ${count} matching mail header${count === 1 ? '' : 's'} in the last seven days.${mail.some((x) => !x.complete) ? ' Some results are incomplete.' : ''}`;
        }
        case 'upcoming_calendar': {
            const { connected, reminders, remindersTruncated } = calendarData.parse(data);
            const date = new Date();
            if (lookup.tomorrow) date.setDate(date.getDate() + 1);
            const day = lookup.tomorrow ? (es ? 'Mañana' : 'Tomorrow') : es ? 'Hoy' : 'Today';
            const time = new Intl.DateTimeFormat(es ? 'es' : 'en', {
                hour: 'numeric',
                minute: '2-digit'
            });
            const events = [
                ...connected.events,
                ...reminders.map((x) => ({ title: x.title, start: x.nextRun, allDay: false }))
            ]
                .filter(
                    (x) =>
                        (x.allDay
                            ? new Date(x.start.slice(0, 10) + 'T12:00:00')
                            : new Date(x.start)
                        ).toDateString() === date.toDateString()
                )
                .sort((a, b) => a.start.localeCompare(b.start));
            const items = events
                .slice(0, 3)
                .map(
                    (x) =>
                        `${x.allDay ? (es ? 'todo el día' : 'all day') : time.format(new Date(x.start))}: “${x.title.slice(0, 90)}”`
                );
            const partial =
                connected.sources.some((x) => !x.complete) ||
                connected.truncated ||
                remindersTruncated;
            const note = !connected.sources.length
                ? es
                    ? ' Solo recordatorios locales.'
                    : ' Local reminders only.'
                : '';
            return `${day}: ${items.join('; ') || (es ? 'no encontré próximos eventos' : 'no upcoming items found')}${events.length > 3 ? '…' : '.'}${note}${partial ? (es ? ' Resultados incompletos.' : ' Results may be incomplete.') : ''}`;
        }
    }
}

async function read(
    lookup: Lookup,
    tools: AgentTool[],
    signal: AbortSignal,
    es: boolean,
    live?: LiveTurn
) {
    const tool = tools.find((t) => t.name === lookup.name);
    const unavailable = es ? 'No pude verificarlo.' : 'I couldn’t verify that lookup.';
    if (!tool) return unavailable;
    live?.trace?.('tool_start', lookup.name);
    try {
        const result = await tool.execute(crypto.randomUUID(), lookup.args, signal);
        signal.throwIfAborted();
        const item = result.content[0];
        if (item?.type !== 'text') return unavailable;
        return summarize(lookup, JSON.parse(item.text), es);
    } catch {
        signal.throwIfAborted();
        return unavailable;
    } finally {
        live?.trace?.('tool_end', lookup.name);
    }
}

export async function liveReply(
    home: string,
    text: string,
    signal: AbortSignal,
    live: LiveTurn | undefined,
    listWorkers: (() => Promise<unknown>) | undefined,
    reason: (history: string) => Promise<string>
) {
    signal.throwIfAborted();
    const s = clean(text),
        es = spanish(s);
    const clarify = es
        ? '¿Puedes repetir la solicitud con más detalle?'
        : 'Could you clarify what you want me to check?';
    if (!s || text.length > 1500) return clarify;
    if (/^(?:stop|never mind|nevermind|forget it|cancel that|para|olvídalo)$/.test(s))
        return es ? 'De acuerdo.' : 'Okay.';
    if (writes.test(s))
        return es
            ? 'No puedo hacer cambios en modo de voz en vivo. Usa el chat.'
            : 'Live is read-only. Use text to confirm changes.';
    const parts = text.trim().split(/\s+(?:and(?: then)?|y)\s+/iu);
    const reads = parts.map(liveLookup);
    if (reads.length <= 2 && reads.every((x): x is Lookup => !!x)) {
        const answers = [];
        for (let i = 0; i < reads.length; i++) {
            signal.throwIfAborted();
            const lookup = reads[i];
            const request = parts[i];
            answers.push(
                await read(
                    lookup,
                    coreTools(home, signal, live, request, listWorkers),
                    signal,
                    es,
                    live
                )
            );
        }
        return answers.join(' ');
    }
    if (negative.test(s) && sensitive.test(s))
        return es ? 'No hice ninguna consulta.' : 'I haven’t looked anything up.';
    if (
        /^(?:what time is it|what(?:'s| is) the time|qué hora es)(?: now| right now| ahora)?$/.test(
            s
        )
    )
        return new Intl.DateTimeFormat(es ? 'es' : 'en', {
            hour: 'numeric',
            minute: '2-digit',
            timeZoneName: 'short'
        }).format(new Date());
    if (/^(?:what day is it|what(?:'s| is) the date|qué día es)(?: today| hoy)?$/.test(s))
        return new Intl.DateTimeFormat(es ? 'es' : 'en', { dateStyle: 'full' }).format(new Date());
    if (/\b(?:inbox|mail|e-?mails?|correo)\b/u.test(s))
        return es
            ? 'Para buscar correos, escribe la dirección exacta del remitente en el chat.'
            : 'To check mail headers, type the exact sender address in chat.';
    if (/\b(?:calendar|meetings?|agenda|appointments?|schedule|calendario|reuniones)\b/u.test(s))
        return es
            ? 'Especifica el día. Por ejemplo, ¿qué tengo en mi calendario mañana?'
            : 'Please specify the day. Try “What’s on my calendar tomorrow?”';
    if (sensitive.test(s) || /\b(?:free tomorrow|free today|busy tomorrow|busy today)\b/u.test(s))
        return clarify;
    if (/^(hello|hi|hey|hola)( tars)?$/u.test(s)) return es ? 'Hola.' : 'Hey.';
    const history = (live?.recent?.() ?? [])
        .filter((x) => x.text.trim())
        .slice(-6)
        .map((x) => ({ role: x.role, text: DLPService.scrub(x.text).slice(0, 420) }));
    const deep = async () => {
        signal.throwIfAborted();
        live?.update({ activity: 'Thinking with Core' });
        // Do not replay unrelated commands as part of a self-contained question.
        const followUp =
            /\b(?:it|its|they|them|this|that|these|those|both|previous|again|more|earlier|above|eso|esto|ambos|anterior|ellos|ellas)\b/iu.test(
                s
            );
        const reply = await reason(followUp ? JSON.stringify(history) : '[]');
        return personalClaim.test(reply.replaceAll('’', "'")) ? clarify : reply;
    };
    if (
        /\b(?:analy[sz]e|compare|in depth|step by step|explain in detail|ask core|analiza|compara)\b/iu.test(
            s
        )
    )
        return deep();
    try {
        live?.update({ activity: 'Understanding speech' });
        const request = DLPService.scrub(text);
        const { route } = await voiceRoute(home, request, signal);
        if (route === 'core') return deep();
        if (route !== 'chat') return clarify;
        live?.update({ activity: 'Preparing reply' });
        const reply = await voiceAnswer(
            home,
            request,
            history,
            signal,
            conversationStyle(profile(home))
        );
        const answer = DLPService.scrub(reply.text).replaceAll('’', "'");
        if (personalClaim.test(answer) || /[<>]|\b(?:function_call|tool_call)\b/u.test(answer))
            return clarify;
        return answer;
    } catch {
        signal.throwIfAborted();
        return deep();
    }
}

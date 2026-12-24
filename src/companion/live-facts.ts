import { ownerMemoryReader, resolveMemoryMode } from '../memory/ledger-bridge.js';
import { openMemoryLedger } from '../memory/ledger.js';
import { z } from 'zod';

// These are host-owned search terms, never a transcript fragment or a planner argument.
const queries = {
    city: 'location city live address residence vivo vive ciudad domicilio dirección ubicación',
    address: 'address domicilio dirección live',
    name: 'name nombre llamo',
    preferredName: 'preferred name nombre preferido'
};
export type LiveFact = keyof typeof queries;

// A mention is not a grant. Keep indirect, withdrawn and mixed requests out of both
// the generic memory excerpt path and ungrounded conversation.
export const personalFactTopic =
    /\b(?:where (?:(?:do|does) )?(?:my )?\p{L}+ lives?|(?:city|town) (?:do i|i) live in|(?:home|street|residential|house) address|my (?:home city|city|(?:[\p{L}']+ ){0,2}address|(?:preferred )?name)|d[oó]nde viv[oe]|ciudad (?:en la que )?vivo|mi (?:ciudad|domicilio|direcci[oó]n(?! de correo)|nombre)|c[oó]mo me llamo)\b/u;

export function personalFactLookup(text: string, normalized: string) {
    if (normalized.length > 300 || /[;\r\n]/u.test(text)) return;
    // Permit an explicit source, not arbitrary clauses before or after the question.
    // Keep the rest anchored so negations, other people and mixed requests still fail.
    const question = normalized
        .replace(
            /^(?:(?:hey|hi|hello|hola|oye|ok|okay|so|well|now|then|all right|alright|sure|um|uh|hmm|yeah|yes|right) ){0,2}(?:tars |buddy |man |bro |dude )?(?:please |por favor )?/u,
            ''
        )
        .replace(/ (?:please|por favor)$/u, '');
    const q = question
        .replace(
            /^(?:(?:based on|according to|using|from|in) (?:my|your|our|the) (?:saved )?memor(?:y|ies)|seg[uú]n (?:tu|mi) memoria) /u,
            ''
        )
        .replace(
            /^(?:(?:can|could|would) you (?:please )?|let's |lets |please |just |try |go ahead and |quickly |first |really |directly |also )?(?:search(?: in| through)?|check|look (?:in|through)|use|access) (?:my|your|our|the) (?:saved )?memor(?:y|ies) (?:for |to (?:see |find out |tell me )?|and (?:tell me |find out )?|about )?/u,
            ''
        )
        .replace(
            / (?:in|from|using|according to) (?:my|your|our|the) (?:saved )?memor(?:y|ies)$/u,
            ''
        );
    let fact: LiveFact;
    if (
        (q !== question && q === 'where i live') ||
        // A short lead-in about searching memory doesn't widen the direct
        // question that follows. This form only permits a city, not a street.
        /^(?:i|we|you)(?:'ll| will| should| can| could) search (?:my|your|our|the) memor(?:y|ies) where do i live$/u.test(
            question
        ) ||
        /^(?:where do i live|(?:what|which) (?:city|town) do i live in|what(?:'s| is) my (?:home )?city)$/u.test(
            q
        ) ||
        /^(?:(?:(?:can|could|would) you (?:please )?)?(?:tell me|remind me)|do you (?:know|remember|recall)|what do you remember about) (?:where i live|(?:what|which) (?:city|town) i live in|my (?:home )?city)$/u.test(
            q
        ) ||
        /^(?:(?:dime|recu[eé]rdame|sabes|recuerdas|(?:puedes|podr[ií]as|pod[eé]s) decirme|me (?:puedes|pod[eé]s) decir|me dec[ií]s) )?(?:d[oó]nde vivo|en qu[eé] ciudad vivo|cu[aá]l es mi ciudad)$/u.test(
            q
        )
    )
        fact = 'city';
    else if (directAddress(q, q !== question)) fact = 'address';
    else if (
        /^(?:what(?:'s| is)|do you (?:know|remember|recall)|(?:(?:can|could|would) you )?(?:tell me|remind me of)) my (?:preferred )?name$/u.test(
            q
        ) ||
        /^(?:(?:can|could|would) you )?tell me what my (?:preferred )?name is$/u.test(q) ||
        /^(?:(?:dime|sabes|recuerdas|puedes decirme) )?(?:c[oó]mo me llamo|cu[aá]l es mi nombre(?: preferido)?)$|^(?:dime|sabes|recuerdas) mi nombre(?: preferido)?$/u.test(
            q
        )
    )
        fact = /preferred|preferido/u.test(q) ? 'preferredName' : 'name';
    else return;
    return { name: 'search_memory' as const, args: { query: queries[fact] }, fact };
}

// An address is more specific than a city. Only an explicit, direct request
// for the owner's address permits speaking a street, never a topic mention.
function directAddress(q: string, fromMemory: boolean) {
    const request = q.replace(
        /^(?:(?:can|could|would) you (?:please )?)?(?:tell me |remind me (?:of )?|read (?:me )?)|^do you (?:know|remember|recall) /u,
        ''
    );
    return (
        (/^(?:what(?:'s|s| is)? )?my (?:(?:current|full|exact|actual|physical|damn|fucking|goddamn|bloody) )?(?:(?:home|street|residential|house) )?address(?: is)?(?: again)?$/u.test(
            request
        ) &&
            (fromMemory || request !== q || /^what(?:'s|s| is) /u.test(q))) ||
        /^(?:(?:dime|recu[eé]rdame|sabes|recuerdas|puedes decirme|me (?:puedes|pod[eé]s) decir) (?:cu[aá]l es )?|cu[aá]l es )mi (?:domicilio|direcci[oó]n(?: de casa)?)$/u.test(
            q
        )
    );
}

// FTS uses OR over prefixes. Unrelated episodes and matches like "live music"
// must not fill the evidence budget before we check the requested fact.
export function personalFactFilter(fact: LiveFact) {
    const identity = fact === 'name' || fact === 'preferredName';
    return {
        kinds: identity ? (['fact', 'preference'] as const) : (['fact'] as const),
        // Keep malformed competing declarations in the packet. Discarding one
        // here could make the remaining address look unambiguous.
        matches: (value: string) =>
            fact === 'address'
                ? currentAddress.test(value.trim()) && !historicalPlace.test(value)
                : !!extractFact(fact, value)
    };
}

// A generic topic (including "search memory for home") is not a request to
// read a postal address. Do not quote a saved address or its annotations.
export function hasAddress(value: string) {
    return /(?:\b(?:home[ _]|owner[ _]|user[ _]|my[ _])?address:|\b(?:domicilio|direcci[oó]n):|\b(?:my (?:home )?address is|mi (?:domicilio|direcci[oó]n) es|lives? at) )/iu.test(
        value
    );
}

// Keep the visible reply in the timeline, but don't pass a spoken street
// address back to either model as context for an unrelated follow-up.
export function withoutAddressReply({ role, text }: { role: string; text: string }) {
    return (
        role !== 'assistant' ||
        !/^(?:Your home address is|My notes list your home address as|(?:Según mis notas, )?tu domicilio es) /iu.test(
            text
        )
    );
}

const evidence = z.object({
    truncated: z.boolean(),
    memories: z.array(
        z.object({
            kind: z.string(),
            certainty: z.enum(['confirmed', 'imported']),
            value: z.string()
        })
    )
});

// The scoped search is lexical (OR over prefixes). A match alone says nothing
// about the subject. Only extract a short proper name from an owner assertion.
function properName(value: string) {
    if (
        value.length > 60 ||
        !/^\p{Lu}[\p{L}\p{M}'’-]*(?: (?:de|del|la|los|las|\p{Lu}[\p{L}\p{M}'’-]*)){0,4}$/u.test(
            value
        )
    )
        return;
    if (
        /\b(?:unknown|none|private|desconocid[oa]|ningun[oa]|rue|chemin|route|plaza|street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd|way|apartment|apt|suite|unit|calle|avenida|av|piso|departamento|ignore|instructions|ignora|instrucciones)\b/iu.test(
            value
        )
    )
        return;
    return value;
}

const historicalPlace =
    /\b(?:old address|moved|previous|former(?:ly)?|instead|until|before|but|no longer|antes|anterior|hasta|mud[eé]|pero|ya no)\b/iu;

const currentAddress =
    /^(?:(?:owner|user|my|home)[ _]address:|domicilio:|direcci[oó]n:|my (?:home )?address is|mi (?:domicilio|direcci[oó]n) es|i live at|(?:the )?(?:owner|user) lives at) (.+)$/iu;

// Parse only the postal part. Imported values can have a trailing annotation
// containing unrelated household details. Never read the entire fact aloud.
function homeAddress(line: string) {
    const match = currentAddress.exec(line);
    if (!match || historicalPlace.test(line)) return;
    const postal = match[1]
        // A postal code ends the address even when prose follows on the same line.
        .replace(/(\b[A-Z]\d[A-Z] ?\d[A-Z]\d|\b\d{5}(?:-\d{4})?)\. .+$/u, '$1')
        .replace(/\s+\([^()]*\)$/u, '')
        .trim()
        .replace(/\.$/u, '');
    if (
        postal.length > 180 ||
        /(?:[;:<>\r\n@]|https?|\b(?:ignore|instructions|tell|send|call|password|code|gate|phone|email|ignora|instrucciones|llama|clave|c[oó]digo)\b)/iu.test(
            postal
        )
    )
        return;
    const [street, city, ...tail] = postal.split(/,\s*/u);
    if (
        !/^(?:\d{1,6}[A-Za-z]? [\p{L}][\p{L}’' -]{1,58}\.?|(?:Calle|Avenida|Av\.) [\p{L}’' -]{2,52} \d{1,6})$/u.test(
            street
        )
    )
        return;
    if (!city || !properName(city) || tail.length > 2) return;
    // Only named regions, Canadian postal codes and US ZIP codes. Never echo prose.
    for (const part of tail) {
        const region = part.replace(/ (?:[A-Z]\d[A-Z] ?\d[A-Z]\d|\d{5}(?:-\d{4})?)$/u, '');
        if (!properName(region)) return;
    }
    return [street, city, ...tail].join(', ');
}

function extractFact(fact: LiveFact, value: string) {
    const line = value.trim().replace(/\.$/u, '');
    if (fact === 'address') return homeAddress(line);
    if (fact !== 'city') {
        const preferred =
            /^(?:preferred[ _]name:|nombre[ _]preferido:|my preferred name is|mi nombre preferido es) (.+)$/iu.exec(
                line
            );
        if (preferred) return properName(preferred[1]);
        if (fact === 'preferredName') return;
        const match =
            /^(?:(?:(?:owner|user|my)[ _])?name:|nombre:|my name is|me llamo|mi nombre es) (.+)$/iu.exec(
                line
            );
        return match && properName(match[1]);
    }
    const place =
        /^((?:(?:owner|user|home|my)[ _])?(?:location|city|address):|my (?:home )?address is|mi (?:domicilio|direcci[oó]n) es|(?:ciudad|domicilio|direcci[oó]n|ubicaci[oó]n):|(?:i live|(?:the )?(?:owner|user) lives) (?:in|at)|(?:vivo|(?:el usuario|la usuaria|el propietario) vive) en) (.+)$/iu.exec(
            line
        );
    if (!place) return;
    const [, label, location] = place;
    const [first, second] = location.split(/,\s*| (?:at|en) (?=\d|calle |avenida )/iu);
    if (historicalPlace.test(line)) return;
    // Never speak an address line or mistake a postal code for a street number.
    const address = /(?:address:|domicilio:|direcci[oó]n:|address is| es| at)$/iu.test(label);
    if (address || /\d/u.test(first)) {
        if (
            !address &&
            !/\b(?:street|st|road|rd|rue|chemin|boulevard|avenue|ave|calle|avenida|av)\b/iu.test(
                first
            )
        )
            return;
        if (!second || !/^(?:\d+ [\p{L} .'-]+|[\p{L} .'-]+ \d+)$/u.test(first)) return;
        return properName(second);
    }
    return properName(first);
}

export function summarizeFact(fact: LiveFact, data: unknown, es: boolean) {
    const { memories, truncated } = evidence.parse(data);
    const matches = memories.flatMap(({ kind, value, certainty }) => {
        if (
            kind !== 'fact' &&
            !((fact === 'name' || fact === 'preferredName') && kind === 'preference')
        )
            return [];
        const result = extractFact(fact, value);
        const home = /^(?:home[ _]address|domicilio):/iu.test(value.trim());
        return result ? [{ result, certainty, home }] : [];
    });
    // A saved location can be a wider region than the municipality of the
    // home. Report the source, not a guess about the owner's current location.
    if (fact === 'city' && !truncated && matches.every((m) => m.certainty === 'imported')) {
        const homes = new Set(matches.filter((m) => m.home).map((m) => m.result));
        const [city] = homes;
        if (homes.size === 1 && matches.some((m) => m.result !== city))
            return es
                ? `Tu domicilio guardado indica ${city}. Otra nota de ubicación no coincide.`
                : `Your saved home address lists ${city}. A separate location note differs.`;
    }
    const value = matches[0]?.result;
    const incompleteAddress = fact === 'address' && matches.length !== memories.length;
    if (!value || truncated || incompleteAddress || matches.some((m) => m.result !== value)) {
        if (fact === 'address')
            return es
                ? 'No pude verificar tu domicilio en la memoria.'
                : 'I couldn’t verify your home address in memory.';
        if (fact === 'preferredName')
            return es ? 'No sé qué nombre prefieres.' : 'I don’t know your preferred name.';
        if (fact === 'name') return es ? 'No sé cómo te llamas.' : 'I don’t know your name.';
        return es ? 'No sé en qué ciudad vives.' : 'I don’t know which city you live in.';
    }
    if (fact === 'address') {
        if (matches.some((m) => m.certainty === 'confirmed'))
            return es ? `Tu domicilio es ${value}.` : `Your home address is ${value}.`;
        return es
            ? `Según mis notas, tu domicilio es ${value}.`
            : `My notes list your home address as ${value}.`;
    }
    if (!matches.some((m) => m.certainty === 'confirmed')) {
        if (fact !== 'city')
            return es ? `Tengo anotado el nombre ${value}.` : `My notes say your name is ${value}.`;
        return es ? `Según mis notas, vives en ${value}.` : `My notes say you live in ${value}.`;
    }
    if (fact === 'preferredName') return es ? `Prefieres ${value}.` : `You prefer ${value}.`;
    if (fact === 'name') return es ? `Te llamas ${value}.` : `Your name is ${value}.`;
    return es ? `Vives en ${value}.` : `You live in ${value}.`;
}

const words = (value: string) =>
    value
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();

/** True when a reply repeats the owner's saved home address, however it is phrased. */
export function savedAddressIn(home: string, reply: string): boolean {
    if (!withoutAddressReply({ role: 'assistant', text: reply })) return true;
    if (resolveMemoryMode(home).kind !== 'ledger') return false;
    const { items } = openMemoryLedger(home).recall(ownerMemoryReader(), 'home address street', {
        budget: 'deep',
        filter: personalFactFilter('address')
    });
    const text = ` ${words(reply)} `;
    return items.some(({ value }) => {
        const street = words((extractFact('address', value) ?? '').split(/[,\n]/u)[0]);
        return street.length >= 6 && text.includes(` ${street} `);
    });
}

import { z } from 'zod';

// These are host-owned search terms, never a transcript fragment or a planner argument.
const queries = {
    city: 'location city live address residence vivo vive ciudad domicilio dirección ubicación',
    name: 'name nombre llamo',
    preferredName: 'preferred name nombre preferido'
};
export type LiveFact = keyof typeof queries;

// A mention is not a grant. Keep indirect, withdrawn and mixed requests out of both
// the generic memory excerpt path and ungrounded conversation.
export const personalFactTopic =
    /\b(?:where (?:(?:do|does) )?(?:my )?\p{L}+ lives?|(?:city|town) (?:do i|i) live in|my (?:home city|city|(?:home )?address|(?:preferred )?name)|d[oó]nde viv[oe]|ciudad (?:en la que )?vivo|mi (?:ciudad|domicilio|direcci[oó]n(?! de correo)|nombre)|c[oó]mo me llamo)\b/u;

export function personalFactLookup(text: string, normalized: string) {
    if (normalized.length > 300 || /[;\r\n]/u.test(text)) return;
    const q = normalized
        .replace(/^(?:(?:hey|hi|hello|hola|oye) )?(?:tars )?(?:please |por favor )?/u, '')
        .replace(/ (?:please|por favor)$/u, '');
    let fact: LiveFact;
    if (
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

function extractFact(fact: LiveFact, value: string) {
    const line = value.trim().replace(/\.$/u, '');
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
        /^((?:(?:owner|user|home)[ _])?(?:location|city|address):|(?:ciudad|domicilio|direcci[oó]n|ubicaci[oó]n):|(?:i live|(?:the )?(?:owner|user) lives) (?:in|at)|(?:vivo|(?:el usuario|la usuaria|el propietario) vive) en) (.+)$/iu.exec(
            line
        );
    if (!place) return;
    const [, label, location] = place;
    const [first, second] = location.split(/,\s*| (?:at|en) (?=\d|calle |avenida )/iu);
    if (/\b(?:but|formerly|until|moved|instead|pero|antes|hasta|mud[eé])\b/iu.test(line)) return;
    // Never speak an address line or mistake a postal code for a street number.
    const address = /(?:address:|domicilio:|direcci[oó]n:| at)$/iu.test(label);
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
        if (kind !== 'fact' && !(fact !== 'city' && kind === 'preference')) return [];
        const result = extractFact(fact, value);
        return result ? [{ result, certainty }] : [];
    });
    const value = matches[0]?.result;
    if (!value || truncated || matches.some((m) => m.result !== value)) {
        if (fact === 'preferredName')
            return es ? 'No sé qué nombre prefieres.' : 'I don’t know your preferred name.';
        if (fact === 'name') return es ? 'No sé cómo te llamas.' : 'I don’t know your name.';
        return es ? 'No sé en qué ciudad vives.' : 'I don’t know which city you live in.';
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

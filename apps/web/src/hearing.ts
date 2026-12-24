/*
 * Decides whether recognized words over a reply are the owner. Loudness cannot tell: barking,
 * typing, dishes and music are as loud as a voice, but recognition finds no words in them.
 */

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Sounds and nods that mean "go on", in English and Spanish. */
const ASIDES = new Set(
    (
        'um uh er hmm hm mm mhm ah oh eh huh uhhuh aha yeah yep yes ok okay right sure cool nice ' +
        'wow este ehm sí si claro vale dale ajá aja bueno ya'
    ).split(' ')
);

/** Recognized words that TARS itself just said, heard through the microphone. */
export function matchesPlayback(transcript: string, played: string, growing = false) {
    const phrase = words(transcript);
    if (!phrase.length) return false;
    const said = words(played);
    const text = ' ' + said.join(' ') + ' ';
    // The last word of a transcript that still grows may be cut.
    if (text.includes(' ' + phrase.join(' ') + (growing ? '' : ' '))) return true;
    if (phrase.length < 4) return false;
    // An echo is often misheard in places. Most of its word pairs still match. A correction repeats
    // words too ("No, move it to Friday"), but it starts or ends with something TARS did not say.
    const pairs = (list: string[]) => list.slice(1).map((word, i) => list[i] + ' ' + word);
    const known = new Set(pairs(said));
    const found = pairs(phrase);
    if (!known.has(found[0]) || (!growing && !known.has(found.at(-1)!))) return false;
    return found.filter((pair) => known.has(pair)).length >= found.length * 0.6;
}

/** Words that only acknowledge. They do not stop a reply. */
export function isAside(transcript: string) {
    const spoken = words(transcript);
    return !!spoken.length && spoken.every((word) => ASIDES.has(word));
}

/** True once a transcript that still grows shows that the owner is talking to TARS. */
export function takesTheFloor(partial: string, played: string, needed: number) {
    if (matchesPlayback(partial, played, true)) return false;
    const spoken = words(partial);
    const last = spoken.length - 1;
    const real = spoken.filter(
        (word, i) =>
            word.length > 1 &&
            !ASIDES.has(word) &&
            // "Ye" may still become "yeah".
            !(i === last && [...ASIDES].some((aside) => aside.startsWith(word)))
    );
    return real.length >= needed;
}

/** The owner wants silence, not an answer. */
export function asksForSilence(transcript: string) {
    return /^(?:(?:ok|okay|hey|tars|please|no|por favor) )*(?:stop|stop (?:it|talking)|never ?mind|forget it|cancel(?: that| it)?|(?:be )?quiet|shut up|enough|para|basta|ya basta|ya está|olvídalo|cancela|silencio|cállate)(?: (?:tars|please|por favor))*$/u.test(
        words(transcript).join(' ')
    );
}

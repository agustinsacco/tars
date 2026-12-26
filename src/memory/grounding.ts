import { DLPService } from '../utils/dlp-service.js';

// prettier-ignore
/** Words that carry no fact, in English and Spanish, without accents. */
const FILLER = new Set([
    'a', 'about', 'after', 'also', 'am', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'but',
    'by', 'can', 'could', 'did', 'do', 'does', 'for', 'from', 'get', 'go', 'got', 'had', 'has',
    'have', 'he', 'her', 'his', 'how', 'i', 'id', 'if', 'ill', 'im', 'in', 'is', 'it', 'its', 'ive',
    'just', 'called', 'let', 'like', 'likes', 'me', 'my', 'named', 'now', 'of', 'ok', 'okay', 'on',
    'or', 'our', 'out', 'owner', 'please', 'prefer', 'prefers', 'really', 'say', 'said', 'says', 'she', 'should', 'so', 'some', 'tars',
    'than', 'that', 'the', 'their', 'them', 'then', 'there', 'they', 'this', 'to', 'told', 'up',
    'user', 'very', 'want', 'wants', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who',
    'why', 'will', 'with', 'would', 'yes', 'you', 'your',
    'al', 'como', 'con', 'cual', 'de', 'del', 'donde', 'dueno', 'el', 'ella', 'en', 'eres', 'es',
    'esa', 'ese', 'eso', 'esta', 'estan', 'este', 'esto', 'estoy', 'fue', 'gusta', 'ha', 'hay', 'he',
    'la', 'las', 'le', 'les', 'lo', 'los', 'mas', 'me', 'mi', 'mis', 'muy', 'nos', 'o', 'para',
    'pero', 'por', 'porque', 'prefiere', 'prefiero', 'que', 'se', 'ser', 'si', 'soy', 'su', 'sus',
    'te', 'tengo', 'tiene', 'tu', 'un', 'una', 'usuario', 'y', 'ya', 'yo'
]);

/** Text long enough to be a pasted mail or page is not the owner stating something about them. */
const MAX_SAID_CHARS = 1_500;
const NEGATION =
    /^(?:not?|never|without|cannot|neither|nor|(?:do|does|did|is|are|was|were|wo|ca|could|should|would|have|has|had)nt|nunca|jamas|sin|ni|tampoco)$/u;

/** Plain words without accents. Every negation becomes "not", so "don't" and "no" compare. */
function words(text: string): string[] {
    const plain = text
        .normalize('NFKD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/['’]s\b/gu, '')
        .replace(/(?<=\p{L})['’](?=\p{L})/gu, '');
    return (plain.match(/[\p{L}\p{N}]+/gu) ?? []).map((word) =>
        NEGATION.test(word) ? 'not' : word
    );
}
const facts = (text: string): string[] => [
    ...new Set(words(text).filter((word) => !FILLER.has(word)))
];

/** "lives" and "live", "vivo" and "vive". Too short a word would match by chance. */
const root = (word: string): string =>
    word.length < 4 ? word : word.replace(/s$/u, '').replace(/[aeio]$/u, '');

/** The same word with another ending. Short words must match whole: "card" is not "cars". */
function sameWord(a: string, b: string): boolean {
    if (a === b) return true;
    if (/\d/u.test(a) || /\d/u.test(b)) return false;
    if (a.length > 3 && b.length > 3 && root(a) === root(b)) return true;
    const [short, long] = a.length < b.length ? [a, b] : [b, a];
    if (short.length < 4) return long === `${short}s`;
    const stem = short.length < 7 ? short.length : Math.ceil(short.length * 0.75);
    return long.length - short.length <= 4 && long.startsWith(short.slice(0, stem));
}

/** The owner's words in a message: without quoted lines, which can hold anyone's text. */
export function ownWords(message: string): string {
    const text = message
        .split('\n')
        .filter((line) => !/^\s*>/u.test(line))
        .join('\n')
        .trim();
    return text.length > MAX_SAID_CHARS ? '' : text;
}

/** "I don't like cilantro" must not become "likes cilantro". Only the parts about it count. */
function sameSense(value: string, wanted: readonly string[], message: string): boolean {
    const about = message
        .split(/[.,;:!?\n]|\b(?:but|because|pero|porque)\b/iu)
        .map(words)
        .filter((part) =>
            wanted.some((word) => word !== 'not' && part.some((other) => sameWord(word, other)))
        );
    return about.some((part) => part.includes('not')) === words(value).includes('not');
}

/**
 * Whether one of the owner's messages says what a memory would keep. The model writes the memory, so
 * this is what stops it from saving its own guess, or text it read in a mail, as the owner's fact.
 * Every word with a meaning must be there: "has a cat" is not "has a dog". With `earlier`, words of the
 * memory that it corrects count too. That is enough to suggest a correction, never to save one.
 */
export function saidByOwner(value: string, messages: readonly string[], earlier = ''): boolean {
    const wanted = facts(value);
    const known = words(earlier);
    return messages.some((message) => {
        const own = ownWords(message);
        const said = words(own);
        const has = (from: readonly string[], word: string) =>
            from.some((other) => sameWord(word, other));
        return (
            wanted.some((word) => word !== 'not' && has(said, word)) &&
            wanted.every((word) => has(said, word) || has(known, word)) &&
            sameSense(value, wanted, own)
        );
    });
}

const PASSWORD =
    'pass(?:word|code|phrase)(?! manager)|contraseña|pin|cvv|api key|clave|log ?in|(?:recovery|security|verification) code|código de (?:seguridad|verificación|recuperación)';
const CARD_NUMBER = /(?:\d[ -]?){13,19}/u;
const TELLS_SECRET = new RegExp(
    `\\b(?:${PASSWORD})\\b[^.]{0,40}?(?:(?:\\b(?:is|es)\\b|[:=])\\s*\\S|\\b\\S*\\d)`,
    'iu'
);
const NAMES_SECRET = new RegExp(`\\b(?:${PASSWORD}|password|token)s?\\b`, 'iu');
/** A key such as "bank_pin" names a secret too. */
const spaced = (text: string): string => text.replace(/[_-]+/gu, ' ');

/** "The wifi password is hunter2" has no shape that a secret scanner knows. */
export function tellsSecret(text: string): boolean {
    return (
        DLPService.scrub(text) !== text || TELLS_SECRET.test(spaced(text)) || CARD_NUMBER.test(text)
    );
}
/** Stricter, for what nobody asked to keep: a message that only names a password is left alone. */
export const namesSecret = (text: string): boolean =>
    NAMES_SECRET.test(spaced(text)) || tellsSecret(text);

const RELATIVE_DAY =
    /\b(?:today|tomorrow|yesterday|tonight|(?:next|last|this) (?:week|weekend|month|year)|(?:mon|tues|wednes|thurs|fri|satur|sun)day|hoy|mañana|ayer|anoche|(?:pr[oó]xim|pasad)[oa]s?|que viene|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)(?!\p{L})/iu;
const SAID_ON = / \(said on \d{4}-\d{2}-\d{2}\)$/u;

/** "Starts on Monday" means nothing next month, so such a fact keeps the day it was said. */
export function datedFact(value: string, at: Date): string {
    if (!RELATIVE_DAY.test(value)) return value;
    const day = [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((part) =>
        String(part).padStart(2, '0')
    );
    return `${value} (said on ${day.join('-')})`;
}

/** Only a plural may differ: Mario is not Maria, and a correction must not look like a repeat. */
const equalWord = (a: string, b: string): boolean => a === b || `${a}s` === b || a === `${b}s`;

/** Whether two memories hold the same facts in another order or with other filler words. */
export function sameFacts(a: string, b: string): boolean {
    const [left, right] = [a, b].map((text) => facts(text.replace(SAID_ON, '')));
    const covers = (one: string[], other: string[]) =>
        one.every((word) => other.some((candidate) => equalWord(word, candidate)));
    return left.length > 0 && covers(left, right) && covers(right, left);
}

/** Distinct query words that a remembered text answers. */
export function sharedFacts(query: string, value: string): { asked: number; found: number } {
    const asked = facts(query);
    const known = words(value);
    return {
        asked: asked.length,
        found: asked.filter((word) => known.some((other) => sameWord(word, other))).length
    };
}

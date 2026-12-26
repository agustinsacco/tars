import { z } from 'zod';
import type { MemoryLedger, MemorySummary } from '../memory/ledger.js';
import { datedFact, namesSecret, ownWords, saidByOwner, sharedFacts } from '../memory/grounding.js';
import { readModelJson } from '../utils/model-json.js';
import {
    memoryRequest,
    onMemorySaved,
    personalMemories,
    propose,
    withMemoryRequest,
    type SavedMemory
} from './tools/ledger-memory-tools.js';

/**
 * Finds the lasting facts in one message the owner typed, after the reply went out. A model that is
 * busy answering often forgets to call a memory tool, or says that it saved something when it did
 * not. With a small local model that kept 0 of 16 facts, and this kept 22 of 22. The reply also
 * stays fast. Measure a change here with scripts/live-eval/memory.mjs.
 */
export const REVIEW_INSTRUCTION = `List the lasting facts that a personal assistant should remember from the owner's message: about them, their people, home, health, work, belongings, preferences, plans or decisions.
Reply with JSON only: {"facts":[{"text":"…"}]}.
Rules:
- Use the owner's own words, in the language of the message. Do not translate. Add nothing they did not say.
- A question, request, mood, thanks, small talk or something only true today is not a fact. Then reply {"facts":[]}.
- When a fact makes a known fact wrong, add its number: {"text":"…","replaces":2}. Do not list a known fact again.
Examples:
"My brother Leo got a dog. Can you order food?" -> {"facts":[{"text":"Brother Leo got a dog"}]}
"Check my email" -> {"facts":[]}
"no me gusta el café, prefiero té" -> {"facts":[{"text":"No le gusta el café, prefiere té"}]}
"I left Acme, I work at Globex now", known 1. Works at Acme -> {"facts":[{"text":"Works at Globex now","replaces":1}]}`;

export const REVIEW_MAX_TOKENS = 1_000;
const MAX_FACTS = 5;
const MAX_FACT_CHARS = 240;
const MAX_KNOWN = 8;

const Facts = z.object({
    facts: z.array(
        z.union([
            z.string().transform((text) => ({ text, replaces: undefined })),
            z.object({ text: z.string(), replaces: z.number().int().nullish() })
        ])
    )
});
export type ReviewedFact = z.infer<typeof Facts>['facts'][number];

/**
 * What a typed message states, without its questions: a small model reads "My sister moved to Rome.
 * Any gift ideas?" as a question and finds no fact in it. Empty when there is nothing to read.
 */
export function statements(message: string): string {
    const text = ownWords(message);
    const { save, forget } = memoryRequest(message);
    if (text.startsWith('/') || forget || namesSecret(text)) return '';
    if (save) return text;
    const said = text
        .replace(/¿[^?]*\?/gu, ' ')
        // "My sister moved to Rome, any gift ideas?" still states something before the comma.
        .replace(/.+?(?:[.!?]+(?=\s|$)|$)/gmu, (part) =>
            /\?\W*$/u.test(part) ? (/^.*(?=[,;:—–])/u.exec(part)?.[0] ?? '') : part
        )
        .trim();
    return (said.match(/[\p{L}\p{N}]+/gu) ?? []).length > 2 ? said : '';
}

/** Saved facts that share a word with the message, so a change replaces the old one. */
export function relatedFacts(ledger: MemoryLedger, text: string): MemorySummary[] {
    return personalMemories(ledger)
        .filter(({ kind }) => kind !== 'episode')
        .map((memory) => ({ memory, found: sharedFacts(text, memory.value).found }))
        .filter(({ found }) => found > 0)
        .sort((a, b) => b.found - a.found)
        .slice(0, MAX_KNOWN)
        .map(({ memory }) => memory);
}

export function reviewPrompt(text: string, known: readonly MemorySummary[]): string {
    return [
        ...(known.length
            ? [
                  'Known facts:',
                  ...known.map(
                      ({ value }, index) =>
                          `${index + 1}. ${value.replace(/\s+/gu, ' ').slice(0, MAX_FACT_CHARS)}`
                  ),
                  ''
              ]
            : []),
        'The owner’s message:',
        JSON.stringify(text)
    ].join('\n');
}

export function parseReview(reply: string): ReviewedFact[] {
    return readModelJson(reply, Facts)?.facts.slice(0, MAX_FACTS) ?? [];
}

const PREFERENCE =
    /\b(?:prefer|like|love|hate|enjoy|avoid|favou?rite|call me|gust|prefier|encant|odi[ao])/iu;

/** Words of a message that says something is different now. */
const CHANGED =
    /\b(?:now|no longer|any ?more|actually|instead|new|chang|moved|left|quit|switch|sold|stopped|used to|ahora|ya no|en realidad|en vez|nuev[oa]|cambi|mud[eéoóa]|dej[eéoó]|vend[ií])/iu;

/**
 * "I work at Globex now" can take the place of "Works at Acme". "Mum got a dog" must not take the
 * place of mum's address, whatever the model says: without a sign of change, or when most of the old
 * fact is about something else, both stay.
 */
function replaces(old: string, fact: string, message: string): boolean {
    const { asked, found } = sharedFacts(old, fact);
    return CHANGED.test(message) && found > 0 && found / asked >= 1 / 3;
}

/** Keeps the facts that the message really says. The model only points at them. */
export function saveReviewed(
    ledger: MemoryLedger,
    message: { readonly id: string; readonly text: string; readonly at: Date },
    known: readonly MemorySummary[],
    facts: readonly ReviewedFact[]
): SavedMemory[] {
    const saved: SavedMemory[] = [];
    const work = () => {
        for (const { text, replaces: number } of facts) {
            const fact = text.replace(/\s+/gu, ' ').replace(/\.$/u, '').trim();
            if (!fact || fact.length > MAX_FACT_CHARS || namesSecret(fact)) continue;
            const old = number ? known[number - 1] : undefined;
            const replaced = old && replaces(old.value, fact, message.text) ? old : undefined;
            const said = saidByOwner(fact, [message.text]);
            // "My sister lives in Porto now" does not say which sister. The owner decides.
            if (!said && !(replaced && saidByOwner(fact, [message.text], replaced.value))) continue;
            const plan = {
                scope: replaced?.scope ?? 'personal',
                kind: replaced?.kind ?? (PREFERENCE.test(fact) ? 'preference' : 'fact'),
                value: datedFact(fact, message.at),
                ...(replaced
                    ? { memoryId: replaced.id, baseRevision: replaced.revision }
                    : { subject: 'owner' })
            } as const;
            withMemoryRequest(said ? memoryRequest(message.text) : undefined, () =>
                propose(
                    ledger,
                    plan,
                    'review',
                    message.id,
                    said ? 'The owner said this in a message' : 'A message seems to correct this',
                    said
                )
            );
        }
    };
    onMemorySaved((memory) => saved.push(memory), work);
    return saved;
}

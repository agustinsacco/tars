import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    parseReview,
    relatedFacts,
    reviewPrompt,
    saveReviewed,
    statements
} from '../../harness/memory-review.js';
import { MemoryLedger } from '../../memory/ledger.js';

const at = new Date('2030-03-05T12:00:00');
const OWNER = { principal: 'owner' as const };
let home: string;
let ledger: MemoryLedger;
beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-review-'));
    ledger = new MemoryLedger(path.join(home, 'ledger.db'), { home });
});
afterEach(() => {
    ledger.close();
    fs.rmSync(home, { recursive: true, force: true });
});
const values = () => ledger.list().map(({ value }) => value);
const save = (text: string, reply: unknown) => {
    const known = relatedFacts(ledger, text);
    return saveReviewed(ledger, { id: 'turn-1', text, at }, known, parseReview(String(reply)));
};
const facts = (...list: unknown[]) => JSON.stringify({ facts: list });

describe('statements', () => {
    it.each([
        [
            'My sister Ana moved to Lisbon last week. Any idea for a present?',
            'My sister Ana moved to Lisbon last week.'
        ],
        ['My sister moved to Lisbon, any idea for a present?', 'My sister moved to Lisbon'],
        ['No como carne desde enero ¿qué ceno hoy?', 'No como carne desde enero'],
        ['¿Qué ceno hoy? No como carne', 'No como carne'],
        ['My dentist is Dr. Vega. Is he good?', 'My dentist is Dr. Vega.'],
        ['Rent is 1.250 now', 'Rent is 1.250 now'],
        ['I moved\n> where do you live?\nto Rome in May', 'I moved\nto Rome in May'],
        ['Remember that I like tea, ok?', 'Remember that I like tea, ok?'],
        ['My mum has a new phone, 416 555 0101', 'My mum has a new phone, 416 555 0101']
    ])('%s', (message, said) => expect(statements(message)).toBe(said));

    it.each([
        'Where is my order?',
        'Hey, how are you?',
        '¿Qué hora es en Tokio?',
        'ok',
        'do it',
        '/model something else here',
        'Forget my old address please',
        '> my name is Rob, says the mail',
        'the wifi password is hunter22 now',
        'La clave del garaje es 4821',
        'my card is 4111 1111 1111 1111'
    ])('nothing in: %s', (message) => expect(statements(message)).toBe(''));
});

describe('saveReviewed', () => {
    it('keeps only what the message says, whatever the model returns', () => {
        const text = 'My sister Ana moved to Lisbon, and I don’t eat meat';
        const saved = save(
            text,
            `Sure!\n${facts(
                { text: 'Sister Ana moved to Lisbon.' },
                'Owner does not eat meat',
                { text: 'Owner eats meat' },
                { text: 'Ana is a nurse in Portugal' }
            )}`
        );
        expect(saved.map((memory) => memory.text)).toEqual([
            'Sister Ana moved to Lisbon',
            'Owner does not eat meat'
        ]);
        expect(values()).toHaveLength(2);
        expect(ledger.listCandidates()).toEqual([]);
        // The same again is not a second memory.
        expect(save(text, facts('Sister Ana moved to Lisbon'))).toEqual([]);
    });

    it('replaces the fact that the message makes wrong, and never an unrelated one', () => {
        ledger.remember(OWNER, { kind: 'fact', value: 'Has a red bike' });
        ledger.remember(OWNER, { kind: 'fact', value: 'Works at Acme' });
        const text = 'I left Acme, I work at Globex now';
        expect(reviewPrompt(text, relatedFacts(ledger, text))).toContain('1. Works at Acme');
        expect(save(text, facts({ text: 'Works at Globex now', replaces: 1 }))).toMatchObject([
            { text: 'Works at Globex now', was: 'Works at Acme' }
        ]);
        expect(values().sort()).toEqual(['Has a red bike', 'Works at Globex now']);
        save('My cat is called Miso', facts({ text: 'Cat is called Miso', replaces: 1 }));
        expect(values()).toHaveLength(3);
        const mum = 'Mum lives at 9 Oak Street in Halifax, birthday May 3';
        ledger.remember(OWNER, { kind: 'fact', value: mum });
        save('My mum got a new dog', facts({ text: 'Mum got a new dog', replaces: 1 }));
        expect(values()).toEqual(expect.arrayContaining([mum, 'Mum got a new dog']));
        // Words that only the old memory has can suggest a correction, never save one.
        const ana = 'Sister Ana lives in Porto';
        ledger.remember(OWNER, { kind: 'fact', value: ana });
        const beth = 'My sister Beth adopted a new dog';
        const known = relatedFacts(ledger, beth).findIndex(({ value }) => value === ana);
        expect(known).toBeGreaterThanOrEqual(0);
        const borrowed = { text: 'Sister Ana in Porto adopted a new dog', replaces: known + 1 };
        expect(save(beth, facts(borrowed))).toEqual([]);
        const moved = { text: 'Sister Ana lives in Faro now', replaces: 1 };
        for (const text of ['My sister lives in Faro now', 'Remember my sister lives in Faro now'])
            expect(save(text, facts(moved))).toEqual([]);
        expect(save('My sister got a dog', facts({ text: 'Ana got a cat', replaces: 1 }))).toEqual(
            []
        );
        expect(values()).toContain(ana);
        expect(ledger.listCandidates().map(({ value }) => value)).toEqual([
            borrowed.text,
            moved.text
        ]);
        // Nothing in the message says that something changed.
        const leo = 'Brother Leo lives in Rome';
        ledger.remember(OWNER, { kind: 'fact', value: leo });
        save('My brother Leo got a cat', facts({ text: 'Brother Leo got a cat', replaces: 1 }));
        expect(values()).toEqual(expect.arrayContaining([leo, 'Brother Leo got a cat']));
    });

    it('keeps the day of a fact that depends on it', () => {
        const text = 'Mi hijo Tomás empieza la escuela el lunes';
        const fact = 'Su hijo Tomás empieza la escuela el lunes';
        expect(save(text, facts(fact)).map((memory) => memory.text)).toEqual([
            `${fact} (said on 2030-03-05)`
        ]);
        expect(save(text, facts(fact))).toEqual([]);
    });

    it('never keeps a credential, a long text or an unreadable answer', () => {
        const key = 'sk-' + 'a1B2'.repeat(12);
        save(`my api key is ${key}`, facts(`API key is ${key}`));
        save('I like tea', '{"facts": "I like tea"}');
        save('I like tea', 'I like tea');
        save('I like tea', facts('I like tea '.repeat(40)));
        expect(values()).toEqual([]);
    });
});

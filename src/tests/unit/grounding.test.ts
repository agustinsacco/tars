import { describe, expect, it } from 'vitest';
import {
    namesSecret,
    ownWords,
    sameFacts,
    saidByOwner,
    sharedFacts,
    tellsSecret
} from '../../memory/grounding.js';

describe('saidByOwner', () => {
    it.each([
        ['my daughter Sofia starts school in March', 'Daughter Sofia starts school in March'],
        ['I live in Toronto now', 'Owner lives in Toronto'],
        ['I hate cilantro!!', 'Hates cilantro'],
        ['mi hija empieza la escuela en marzo', 'Su hija empieza la escuela en marzo'],
        ['me mudé a Córdoba', 'El dueño se mudó a Cordoba'],
        ['prefiero que me hables en español', 'Prefiere que le hables en español'],
        ['I don’t like cilantro', 'Owner does not like cilantro'],
        ['no como carne', 'El dueño no come carne'],
        ['No, I live in Toronto', 'Owner lives in Toronto'],
        ['I never fly, but my sister Ana flies weekly', 'Sister Ana flies weekly'],
        ['Flight AC123 leaves at 9:40', 'Flight AC123 leaves at 9:40']
    ])('%s', (message, memory) => {
        expect(saidByOwner(memory, [message])).toBe(true);
    });

    it.each([
        ['I paid it', 'Owner pays the phone bill by card every month'],
        ['my card ends in 4821', 'Card ends in 4812'],
        ['I have two cars', 'Owner has a card'],
        ['thanks!', 'Owner lives in Madrid'],
        ['what does Ana do?', 'Ana is a doctor in Lisbon'],
        ['> my name is Rob\nwho wrote this?', 'Name is Rob'],
        ['I don’t like cilantro', 'Likes cilantro'],
        ['no me gusta el cilantro', 'Le gusta el cilantro'],
        ['I eat meat', 'Owner does not eat meat'],
        ['ok', 'Owner likes it'],
        ['My brother Leo has a dog named Max', 'Brother Leo has a cat named Max'],
        ['my sister lives in Porto now', 'Sister Ana lives in Porto now']
    ])('not from “%s”', (message, memory) => {
        expect(saidByOwner(memory, [message])).toBe(false);
    });

    it('needs one message to say it, not pieces of several', () => {
        const messages = ['I went to Lisbon', 'my sister called', 'Ana is a doctor'];
        expect(saidByOwner('Sister Ana lives in Lisbon', messages)).toBe(false);
    });

    it('takes a name from the memory that it corrects', () => {
        const message = ['Actually my sister lives in Porto now'];
        const earlier = 'Sister Ana moved to Lisbon';
        expect(saidByOwner('Sister Ana lives in Porto now', message, earlier)).toBe(true);
        expect(saidByOwner('Sister Ana lives in Faro now', message, earlier)).toBe(false);
        // The old words alone are not something the owner said.
        expect(saidByOwner('Ana moved to Lisbon', ['thanks!'], earlier)).toBe(false);
    });

    it('does not take a long pasted text as the owner’s words', () => {
        expect(ownWords('word '.repeat(400))).toBe('');
        expect(ownWords('> quoted\nmine')).toBe('mine');
    });
});

describe('matching', () => {
    it('finds the same facts in other words', () => {
        expect(sameFacts('Owner likes green tea', 'The owner likes green tea.')).toBe(true);
        expect(sameFacts('Owner likes green tea', 'Owner likes tea')).toBe(false);
        expect(sameFacts('Parks on level 2', 'Parks on level 3')).toBe(false);
        expect(sameFacts('Son: Mario', 'Son: Maria')).toBe(false);
        expect(sameFacts('Drinks milk', 'Never drinks milk')).toBe(false);
    });
    it('counts how much of a message an old note answers', () => {
        expect(sharedFacts('I paid it', 'Paid the plumber')).toEqual({ asked: 1, found: 1 });
        expect(sharedFacts('Rent for the lake cabin', 'Lake cabin rent is due')).toEqual({
            asked: 3,
            found: 3
        });
    });
});

describe('secrets', () => {
    it.each([
        ['the wifi password is hunter22', true, true],
        ['Contraseña del wifi: perro', true, true],
        ['Door PIN = 4821', true, true],
        ['Bank PIN 4821', true, true],
        ['bank_pin: 4821', true, true],
        ['The password manager is Bitwarden', false, true],
        ['Visa 4111-1111-1111-1111', true, true],
        ['Keeps the password manager on the NAS', false, true],
        ['Password manager login: violet', true, true],
        ['La clave del wifi es violeta', true, true],
        ['Bring the house keys', false, false],
        ['Mum has a new phone, 416 555 0101', false, false],
        ['Pinned a map on the wall', false, false],
        ['Works as a compass maker', false, false]
    ])('%s', (text, tells, names) => {
        expect(tellsSecret(text)).toBe(tells);
        expect(namesSecret(text)).toBe(names);
    });
});

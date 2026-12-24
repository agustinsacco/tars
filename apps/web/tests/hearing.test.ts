import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asksForSilence, isAside, matchesPlayback, takesTheFloor } from '../src/hearing.ts';

const played = 'You have two new emails. The first is from the garden club about Thursday.';

test('recognizes its own words, also misheard ones, but not a new sentence', () => {
    assert.ok(matchesPlayback('LA salsa.', 'Aquí está la salsa.'));
    assert.ok(!matchesPlayback('No, la salsa', 'Aquí está la salsa.'));
    assert.ok(matchesPlayback('the first is from the garden cup about Thursday', played));
    assert.ok(!matchesPlayback('is the first one from my sister', played));
    // A correction repeats what TARS said.
    const plan = 'I will move the dentist meeting to Thursday at four.';
    for (const text of [
        'No, move the dentist meeting to Friday',
        'move the dentist meeting to Friday'
    ])
        assert.ok(!matchesPlayback(text, plan), text);
    assert.ok(takesTheFloor('No, move the dentist', plan, 1));
    assert.ok(!matchesPlayback('', played));
    assert.ok(!matchesPlayback('...', played));
});

test('stops for the owner, not for a sound, a nod or its own echo', () => {
    for (const partial of ['', 'uh', 'Ye', 'yeah', 'okay', 'mm', 'the fir', 'garden club', 'S'])
        assert.equal(takesTheFloor(partial, played, 1), false, partial);
    for (const partial of ['Stop', 'Wait', 'No the', 'Hold on', 'what', 'Espera', 'okay but wh'])
        assert.equal(takesTheFloor(partial, played, 1), true, partial);
    assert.equal(takesTheFloor('Wait', played, 2), false);
    assert.equal(takesTheFloor('Wait a minute', played, 2), true);
});

test('tells a nod and a request for silence from a request', () => {
    for (const text of ['Yeah.', 'Okay, cool', 'Ajá, claro', 'uh huh'])
        assert.ok(isAside(text), text);
    for (const text of ['Yeah but why?', 'No', '']) assert.ok(!isAside(text), text);
    for (const text of ['Stop.', 'Okay, stop', 'TARS, never mind', 'Para, por favor', 'Cállate'])
        assert.ok(asksForSilence(text), text);
    for (const text of ['Stop the timer', 'Cancel my meeting', 'Para qué sirve']) {
        assert.ok(!asksForSilence(text), text);
    }
});

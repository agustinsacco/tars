import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Replies, type SpokenPart } from '../src/replies.ts';

const working: SpokenPart = { text: 'Checking your email.', progress: true };
const answer: SpokenPart[] = [{ text: 'You have two emails.' }, { text: 'One is from Lee.' }];

test('reads a growing answer once, joining the sentences that are ready', () => {
    const replies = new Replies();
    replies.open('a');
    assert.equal(replies.next(), undefined);
    replies.update('a', answer.slice(0, 1), false);
    const first = replies.next()!;
    assert.equal(first.text, 'You have two emails.');
    replies.begin(first);
    replies.heard(first);
    assert.equal(replies.next(), undefined);
    replies.update('a', [...answer, { text: 'Bye.' }], true);
    const rest = replies.next()!;
    assert.equal(rest.text, 'One is from Lee. Bye.');
    replies.heard(rest);
    assert.ok(!replies.waiting);
});

test('skips a progress line that the answer overtook', () => {
    const replies = new Replies();
    replies.open('a');
    replies.update('a', [working, ...answer], true);
    assert.equal(replies.next()!.text, 'You have two emails. One is from Lee.');
});

test('goes on from the first sentence that was not heard to its end', () => {
    const replies = new Replies();
    replies.open('a');
    replies.update('a', answer, true);
    const line = replies.next()!;
    replies.begin(line);
    replies.heard(line, 25);
    assert.equal(replies.next()!.text, 'One is from Lee.');
});

test('keeps promised work while the owner talks, and drops an answer they talked over', () => {
    const replies = new Replies();
    replies.open('mail');
    replies.update('mail', [working], false);
    const line = replies.next()!;
    replies.begin(line);
    replies.heard(line);
    assert.deepEqual(replies.open('chat'), []);
    replies.update('mail', [working, ...answer], true);
    replies.update('chat', [{ text: 'Still on it.' }], true);
    const chat = replies.next()!;
    assert.equal(chat.id, 'chat');
    replies.begin(chat);
    replies.heard(chat);
    const mail = replies.next()!;
    assert.equal(mail.id, 'mail');
    replies.begin(mail);
    assert.deepEqual(replies.open('next'), ['mail']);
    // More words right after a request replace it. Work the host announced stays.
    assert.deepEqual(replies.open('correction'), ['next']);
    replies.update('correction', [working], false);
    assert.deepEqual(replies.open('more'), []);
    assert.deepEqual(replies.clear(), ['correction', 'more']);
});

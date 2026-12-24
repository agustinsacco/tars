import { describe, expect, it } from 'vitest';
import { speakable, SpeechTrack, takeSentences } from '../../gateway/speech.js';

describe('takeSentences', () => {
    it('keeps the unfinished end for later', () => {
        expect(takeSentences('You have two emails. One is from')).toEqual({
            sentences: ['You have two emails.'],
            rest: ' One is from'
        });
        // The next character decides whether this full stop ends a sentence.
        expect(takeSentences('It costs 3.').sentences).toEqual([]);
        expect(takeSentences('Really?! “Yes.” Sure').sentences).toEqual(['Really?!', '“Yes.”']);
        expect(takeSentences('First line\nSecond').sentences).toEqual(['First line']);
    });
    it.each(['Dr. Lee called', 'See you at 5 p.m. tomorrow', 'It is 3.5 miles', 'J. Smith wrote'])(
        'does not split inside: %s',
        (text) => expect(takeSentences(text + '\n').sentences).toEqual([text])
    );
});

describe('speakable', () => {
    it.each([
        ['**Two** new [messages](https://example.test/a)', 'Two new messages'],
        ['- See https://example.test/x now', 'See now'],
        ['Done ✅', 'Done'],
        ['```sh\nrm -rf x\n```', ''],
        ['---', '']
    ])('reads %j as %j', (raw, spoken) => expect(speakable(raw)).toBe(spoken));
});

describe('SpeechTrack', () => {
    const track = (request = 'Can you check my email?') => {
        const clock = { ms: 0 };
        const speech = new SpeechTrack(request, () => clock.ms);
        return { clock, speech, said: () => speech.parts().map(({ text }) => text) };
    };
    it('says each finished sentence once, then only what the stream did not', () => {
        const { speech, said } = track();
        speech.write('You have two emails. One is');
        expect(said()).toEqual(['You have two emails.']);
        speech.write(' from Lee.');
        speech.finish('You have two emails. One is from Lee. That change has not run yet.');
        expect(said()).toEqual([
            'You have two emails.',
            'One is from Lee.',
            'That change has not run yet.'
        ]);
    });
    it('leaves code on the screen, however it is cut', () => {
        const { speech, said } = track();
        const reply = 'Run this.\n```sh\nnpm test. Then wait.\n```\nThen tell me.';
        for (const letter of reply) speech.write(letter);
        speech.finish(reply);
        expect(said()).toEqual(['Run this.', 'Then tell me.']);
    });
    it('names a lookup only after its tool has started', () => {
        const { clock, speech, said } = track();
        clock.ms = 400;
        expect(said()).toEqual([]);
        speech.step('1', 'read_inbox_headers', 'running');
        clock.ms = 800;
        expect(said()).toEqual([]);
        clock.ms = 1_000;
        expect(speech.parts()).toEqual([{ text: 'Checking your email.', progress: true }]);
    });
    it('does not name a lookup that already finished', () => {
        const { clock, speech, said } = track();
        speech.step('1', 'read_inbox_headers', 'running');
        speech.step('1', 'read_inbox_headers', 'done');
        clock.ms = 1_000;
        expect(said()).toEqual([]);
    });
    it('breaks a long silence a few times, in the language of the request, then stays quiet', () => {
        const { clock, said } = track('¿Puedes revisar mi correo?');
        for (clock.ms = 0; clock.ms < 120_000; clock.ms += 250) said();
        expect(said()).toEqual([
            'Dame un segundo.',
            'Sigo en eso.',
            'Todavía estoy trabajando en eso.'
        ]);
    });
    it('adds no progress line once the answer started or the turn ended', () => {
        const { clock, speech, said } = track();
        speech.write('Two emails. ');
        clock.ms = 60_000;
        speech.say('Checking your email.');
        expect(said()).toEqual(['Two emails.']);
        speech.stop();
        speech.write('More. ');
        speech.finish('More.');
        expect(said()).toEqual(['Two emails.']);
    });
    it('drops unfinished text that only led up to a tool call', () => {
        const { speech, said } = track();
        speech.write('Let me look. I will now');
        speech.reset();
        speech.write('Nothing new. ');
        speech.finish('Nothing new.');
        expect(said()).toEqual(['Let me look.', 'Nothing new.']);
    });
});

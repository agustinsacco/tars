import { describe, expect, it } from 'vitest';
import {
    alertFromText,
    alertMessage,
    alertRecord,
    buildAlert,
    MAX_POINTS
} from '../../attention/alert.js';

describe('buildAlert', () => {
    it('puts the news first, then short facts and the next step', () => {
        const alert = buildAlert(
            {
                headline: '**Acme Phone rejected your payment.**',
                points: ['- The bill is 40 dollars.', '2. It is due on Friday.'],
                action: 'Pay it on their site.'
            },
            'Bills check'
        );
        expect(alertMessage(alert)).toBe(
            [
                '**Acme Phone rejected your payment**',
                '- The bill is 40 dollars.\n- It is due on Friday.',
                '**Next:** Pay it on their site.',
                '_Bills check_'
            ].join('\n\n')
        );
        expect(alertRecord(alert)).toBe(alertMessage(alert));
    });

    it('keeps the message short and moves the rest to the report', () => {
        const alert = buildAlert({
            headline: 'word '.repeat(60),
            points: ['One.', 'Two.', 'Three.', 'Four.', 'five '.repeat(80)],
            details: '## Report\n\nAll of it.'
        });
        const message = alertMessage(alert);
        expect(alert.title.length).toBeLessThanOrEqual(120);
        expect(message.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(
            MAX_POINTS
        );
        expect(message).toContain('_Full report in Inbox_');
        expect(message).not.toMatch(/Four\.|All of it/);
        expect(message.length).toBeLessThan(1_000);
        expect(alertRecord(alert)).toMatch(/Four\.[\s\S]+five five[\s\S]+All of it\./);
    });

    it('accepts what models write instead of the exact fields', () => {
        expect(buildAlert({ headline: 'Done', points: 'One.\nTwo.' as never }).detail).toBe(
            '- One.\n- Two.'
        );
        expect(buildAlert({ headline: 'Done', points: null as never, action: null }).detail).toBe(
            ''
        );
        expect(() => buildAlert({ headline: ' ' })).toThrow();
    });
});

describe('alertFromText', () => {
    it('splits a paragraph into a headline and lines', () => {
        const text =
            'The bill was rejected again. The card has expired. Update it before Friday. Nothing else changed. All fine otherwise.';
        const alert = alertFromText(text);
        expect(alert.title).toBe('The bill was rejected again');
        expect(alertMessage(alert)).toContain(
            '- The card has expired.\n- Update it before Friday.'
        );
        expect(alertRecord(alert)).toContain(text);
    });

    it('keeps a given title and does not repeat it', () => {
        expect(alertFromText('Call Ana', 'Call Ana')).toEqual({ title: 'Call Ana', detail: '' });
        expect(alertFromText('Buy milk.', 'Reminder: Shop').detail).toBe('- Buy milk.');
        expect(alertFromText('').title).toBe('Update');
    });
});

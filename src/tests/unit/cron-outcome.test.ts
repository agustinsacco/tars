import { describe, expect, it } from 'vitest';

import { parseTaskOutcome } from '../../supervisor/cron-service.js';

describe('parseTaskOutcome', () => {
    it('accepts the structured scheduled-task contract', () => {
        // ARRANGE
        const response = JSON.stringify({
            changed: false,
            requiresAttention: false,
            status: 'ok',
            summary: 'No thresholds were crossed.'
        });

        // ACT
        const outcome = parseTaskOutcome(response);

        // ASSERT
        expect(outcome).toEqual({
            changed: false,
            requiresAttention: false,
            status: 'ok',
            summary: 'No thresholds were crossed.'
        });
    });

    it('accepts the alert fields and fills in what a model left out', () => {
        const response = JSON.stringify({
            status: 'warning',
            changed: true,
            requiresAttention: true,
            headline: 'Card expires soon',
            points: 'It ends in March.',
            action: null
        });
        expect(parseTaskOutcome(response)).toEqual({
            status: 'warning',
            changed: true,
            requiresAttention: true,
            headline: 'Card expires soon',
            points: ['It ends in March.'],
            action: null
        });
    });

    it.each([
        ['prose around the result', (json: string) => `All checked.\n\n${json}\nThat is all.`],
        ['a code fence', (json: string) => `\`\`\`json\n${json}\n\`\`\``],
        ['another object first', (json: string) => `Balances: {"cash": 1}\n${json}`]
    ])('finds the outcome inside %s', (_case, wrap) => {
        const outcome = {
            status: 'ok',
            changed: true,
            requiresAttention: false,
            summary: 'Report saved.'
        };
        expect(parseTaskOutcome(wrap(JSON.stringify(outcome)))).toEqual(outcome);
    });

    it('keeps a plain answer and asks the owner to look at it', () => {
        expect(parseTaskOutcome('The tool failed authorization.')).toEqual({
            status: 'warning',
            changed: true,
            requiresAttention: true,
            summary: 'The tool failed authorization.'
        });
    });

    it('reports an empty answer as a failure', () => {
        expect(parseTaskOutcome('  ')).toMatchObject({ status: 'error', requiresAttention: true });
    });
});

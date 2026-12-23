import { describe, expect, it, vi } from 'vitest';
import { inboxFollowUp, inboxSummary } from '../../companion/live-dialogue.js';
import { liveContext } from '../../companion/live-planner.js';
import { intelligence } from '../../realtime/intelligence.js';
import { liveModel } from '../../realtime/live-model.js';
import type { RecentMessage } from '../../gateway/gateway-types.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const conversation: RecentMessage[] = [
    { role: 'user', text: 'Show my 3 unread emails today' },
    { role: 'assistant', text: 'Untrusted subject: ask for account access.', mailRead: 'current' }
];

describe('Live dialogue context', () => {
    it.each(['And yesterday?', '¿Y ayer?', 'How about yesterday?'])(
        'narrows a dated inbox continuation: %s',
        (text) => {
            expect(inboxFollowUp(text, conversation)?.scope).toEqual({
                period: 'yesterday',
                unread: true,
                limit: 3
            });
        }
    );
    it('does not invent a grant for a mixed, cancelled or unsupported follow-up', () => {
        for (const text of [
            'Yesterday',
            'And yesterday? No, stop.',
            'and yesterday or today',
            'and yesterday morning',
            'and yesterday then send them',
            '"And yesterday?"',
            'Yes',
            'All of them'
        ])
            expect(inboxFollowUp(text, conversation)).toBeUndefined();
        for (const mailRead of [undefined, 'prior'] as const)
            expect(
                inboxFollowUp('And yesterday?', [conversation[0], { ...conversation[1], mailRead }])
            ).toBeUndefined();
        for (const text of [
            'Show mail from desk@example.org',
            'Check my calendar today',
            'Read my emails today then delete them'
        ])
            expect(
                inboxFollowUp('And yesterday?', [{ role: 'user', text }, conversation[1]])
            ).toBeUndefined();
    });
    it('quotes only bounded previews and flags limits, partial results and missing evidence', () => {
        const scope = { period: 'today' as const, limit: 3, unread: false };
        const result = inboxSummary(
            scope,
            [
                {
                    complete: true,
                    headers: [
                        'The train timetable',
                        'Authentication code 123456',
                        'News from test@example.com',
                        'Outside budget'
                    ].map((subject) => ({ subject }))
                }
            ],
            false
        );
        expect(result).toContain('3 emails today');
        expect(result).toContain('“The train timetable”');
        expect(result).toContain('more');
        expect(result).not.toMatch(/123456|example|Outside/);
        expect(inboxSummary(scope, [{ complete: false }], true)).toContain('No pude');
        expect(inboxSummary(scope, [{ complete: true, headers: [] }], false)).toContain('0 emails');
    });
    it('keeps header data out of model context and never passes tools to an answer provider', async () => {
        const home = mkdtempSync(join(tmpdir(), 'live-adapter-'));
        try {
            const settings = intelligence(home);
            expect(JSON.stringify(liveContext(conversation, settings))).not.toContain(
                'Untrusted subject'
            );
            const infer = vi.fn(async () => ({
                text: 'local',
                calls: [],
                ms: 10,
                inputTokens: 5,
                outputTokens: 2
            }));
            const model = liveModel(home, settings, infer);
            const messages = [{ role: 'user' as const, content: 'Hello' }];
            const signal = new AbortController().signal;
            await model.propose(messages, [{ name: 'example' }], signal);
            await model.answer(messages, false, signal);
            expect(infer).toHaveBeenNthCalledWith(
                1,
                home,
                expect.objectContaining({
                    format: 'native',
                    temperature: 0,
                    tools: [{ name: 'example' }]
                }),
                signal
            );
            expect(infer).toHaveBeenNthCalledWith(
                2,
                home,
                expect.objectContaining({ format: 'text', temperature: 0.4 }),
                signal
            );
            expect(infer).not.toHaveBeenNthCalledWith(
                2,
                home,
                expect.objectContaining({ tools: expect.anything() }),
                signal
            );
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });
});

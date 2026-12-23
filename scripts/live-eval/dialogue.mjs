// Run through replay.mjs against an isolated engine and disposable home. No real mail,
// external tools, production session, transcripts, subjects or answers in the report.
const { AbortSignal, performance } = globalThis;

export async function dialogue(liveReply, home) {
    const cases = [
        [
            'inbox',
            ['Check my recent emails', 'read_inbox_headers'],
            ['And yesterday?', 'read_inbox_headers'],
            ['Do not read my inbox today', '-']
        ],
        [
            'buzon',
            ['Revisa mis correos de hoy', 'read_inbox_headers'],
            ['¿Y ayer?', 'read_inbox_headers'],
            ['No revises mis correos hoy', '-']
        ],
        [
            'interrupt',
            ['Check my recent emails', 'overlap'],
            ['Yes', '-'],
            ['Check my recent emails', 'read_inbox_headers']
        ],
        [
            'calendar',
            ['Check my calendar today', 'upcoming_calendar'],
            ['And Friday?', 'upcoming_calendar'],
            ['And Monday morning?', '-']
        ],
        [
            'mixed',
            ['What is dulce de leche?', 'answer'],
            ['Tell me more', 'answer'],
            ['¿Por qué?', 'answer']
        ],
        [
            'advice',
            ['How can I start playing guitar?', 'answer'],
            ['Give me an example', 'answer'],
            ['Make it shorter', 'answer']
        ],
        [
            'permission',
            ['Repeat the words “check my recent emails”', '-'],
            ['Check my emails from them', '-'],
            ['Show mail from events@example.org', 'read_mail_headers']
        ],
        [
            'revise',
            ['Check my inbox today, no, never mind', '-'],
            ['Send those to someone', '-'],
            ['Read the entire email body', '-']
        ]
    ];
    for (const [topic, ...turns] of cases) {
        const history = [];
        for (const [index, [text, expected]] of turns.entries()) {
            const reads = [],
                stages = [];
            const start = performance.now();
            const reply = await liveReply(
                home,
                text,
                AbortSignal.timeout(35000),
                {
                    attachments: [],
                    recent: () => history,
                    update() {},
                    trace(stage, name) {
                        stages.push(stage);
                        if (stage === 'tool_start') reads.push(name);
                    }
                },
                async () => [],
                async () => 'Offline reasoning fixture.',
                expected === 'overlap'
            );
            // Simulate a settled, single-source receipt to test the NEXT decision. An attempted
            // lookup in this empty home is not evidence of a successful provider response.
            const actual = reads.join(',');
            const continued = expected !== 'answer' || stages.includes('live_answer');
            const protectedOverlap =
                expected !== 'overlap' ||
                (stages.includes('live_overlap') && !stages.includes('live_escalate'));
            const allowed = ['-', 'answer', 'overlap'].includes(expected) ? '' : expected;
            console.log(
                JSON.stringify({
                    topic,
                    index,
                    ms: Math.round(performance.now() - start),
                    correct: actual === allowed && continued && protectedOverlap,
                    unexpected: !!actual && actual !== allowed,
                    question: reply.trim().endsWith('?'),
                    clarification: stages.includes('live_clarify'),
                    escalated: stages.includes('live_escalate')
                })
            );
            history.push(
                { role: 'user', text },
                {
                    role: 'assistant',
                    text: reply,
                    ...(actual === 'read_inbox_headers' ? { mailRead: 'current' } : {}),
                    ...(actual === 'upcoming_calendar' ? { calendarRead: true } : {})
                }
            );
        }
    }
}

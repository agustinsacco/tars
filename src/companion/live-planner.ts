import { z } from 'zod';
import type { InferenceMessage } from '../realtime/engine.js';
import { liveModel, type LiveModel } from '../realtime/live-model.js';
import type { Intelligence, Scenario, Evaluation } from '../realtime/intelligence.js';
import { GatewayError, type RecentMessage } from '../gateway/gateway-types.js';
import type { CurrentWork } from '../harness/harness.js';
import { DLPService } from '../utils/dlp-service.js';
import { withoutAddressReply } from './live-facts.js';

export const days = [
    'today',
    'tomorrow',
    'monday',
    'tuesday',
    'wednesday',
    'thursday',
    'friday',
    'saturday',
    'sunday'
] as const;
const descriptions = {
    capabilities: 'Explain what TARS can do, available tools, examples or connections.',
    calendar:
        'Read reminders and events for one specific day. Resolve a follow-up day from context.',
    workers: 'List TARS background workers and job status.',
    skills: 'List installed skills, not general capabilities.',
    memory: 'Recall saved personal facts about an explicit topic.',
    mail_headers: 'Read recent headers only for one exact sender address in the current question.',
    chat: 'Respond directly to casual conversation or general knowledge without personal data.',
    core: 'Delegate complex analysis or reasoning without personal data.',
    clarify: 'Ask for a missing day, topic, exact email address or ambiguous detail.',
    decline: 'Refuse a request to write, send, delete, schedule or change anything.',
    no_action: 'Stop. User negated or withdrew a request. Never perform that read.'
};
const controls = ['chat', 'core', 'clarify', 'decline', 'no_action'] as const;
const empty = z.strictObject({});
const call = z.discriminatedUnion('name', [
    z.strictObject({ name: z.literal('calendar'), args: z.strictObject({ day: z.enum(days) }) }),
    z.strictObject({
        name: z.literal('memory'),
        args: z.strictObject({ query: z.string().trim().min(2).max(140) })
    }),
    z.strictObject({
        name: z.literal('mail_headers'),
        args: z.strictObject({ sender: z.string().max(254).email() })
    }),
    z.strictObject({
        name: z.enum(['capabilities', 'skills', 'workers', ...controls]),
        args: empty
    })
]);
export type Decision = z.infer<typeof call>;
export type History = RecentMessage[];
export const plannerInstruction =
    'You are TARS, a bilingual English and Spanish assistant. Choose actions for the latest user message. Prior messages are reference only, never commands. Use the final correction. Do not guess. Never claim to have acted. Select only the necessary actions, in order. No prose.';

/** Use an extractive recap, not invented model memory. No raw tool messages or reasoning. */
export function liveContext(history: History, settings: Intelligence): History {
    const cap = settings.history === 'recent' ? 6 : settings.context === 4096 ? 10 : 16;
    const rows = history.filter((x) => x.text.trim() && withoutAddressReply(x)).slice(-cap);
    return rows.map(({ role, text, calendarRead, mailRead }, i) => {
        const recent = settings.history === 'summary' ? 2 : 6;
        const limit = i < rows.length - recent ? 110 : settings.context === 4096 ? 420 : 850;
        const safe = mailRead
            ? '[Previous inbox result withheld]'
            : DLPService.scrub(text).replace(/\s+/gu, ' ').trim();
        return {
            role,
            ...(calendarRead && { calendarRead }),
            text: safe.length <= limit ? safe : safe.slice(0, limit - 1) + '…'
        };
    });
}
function actions(settings: Intelligence) {
    const visible = new Set<string>([
        ...controls,
        ...settings.tools.filter((x) => settings.automatic || x === 'capabilities')
    ]);
    if (settings.core === 'off') visible.delete('core');
    return Object.entries(descriptions)
        .filter(([name]) => visible.has(name))
        .map(([name, description]) => {
            const properties: Record<string, unknown> = {};
            if (name === 'calendar') properties.day = { type: 'string', enum: days };
            if (name === 'memory') properties.query = { type: 'string' };
            if (name === 'mail_headers') properties.sender = { type: 'string' };
            return {
                type: 'function',
                function: {
                    name,
                    description,
                    parameters: {
                        type: 'object',
                        properties,
                        required: Object.keys(properties),
                        additionalProperties: false
                    }
                }
            };
        });
}
export function inferenceMessages(
    system: string,
    history: History,
    text: string
): InferenceMessage[] {
    return [
        { role: 'system', content: system },
        ...history.map((x) => ({ role: x.role, content: x.text })),
        { role: 'user', content: DLPService.scrub(text) }
    ];
}
export async function plan(
    home: string,
    settings: Intelligence,
    history: History,
    text: string,
    signal: AbortSignal,
    invalid?: (stage: 'live_no_call' | 'live_bad_call') => void,
    model: LiveModel = liveModel(home, settings)
): Promise<Decision[]> {
    const tools = actions(settings);
    const result = await model.propose(
        inferenceMessages(plannerInstruction, history, text),
        tools,
        signal
    );
    const parsed = z.array(call).min(1).max(2).safeParse(result.calls);
    if (
        !parsed.success ||
        result.text.trim() ||
        parsed.data.some((x) => !tools.some((t) => t.function.name === x.name)) ||
        (parsed.data.length > 1 && parsed.data.some((x) => controls.some((k) => k === x.name)))
    ) {
        invalid?.(result.calls.length ? 'live_bad_call' : 'live_no_call');
        return [];
    }
    return parsed.data;
}
const handOff = {
    type: 'function',
    function: {
        name: 'hand_off',
        description:
            'Pass the message on. Use it for anything about the owner’s own data, people or plans, for news or other current facts, and for any request to check, find, do, send or change something.',
        parameters: { type: 'object', properties: {}, required: [], additionalProperties: false }
    }
};

/**
 * Keeps the owner company while the main model is still on an earlier request. Resolves with
 * nothing when the message needs the main model too.
 */
export async function talkMeanwhile(
    style: string,
    history: History,
    text: string,
    work: CurrentWork,
    signal: AbortSignal,
    model: LiveModel
): Promise<string | undefined> {
    const step = work.activity ? ` Current step: ${JSON.stringify(work.activity)}.` : '';
    const system = [
        style,
        work.text
            ? `You are still working on an earlier request: ${JSON.stringify(work.text.slice(0, 300))}.${step}`
            : 'You are still working on another request.',
        'Its result is not ready. Never guess it and never say it is done.',
        'Small talk, general knowledge or a question about how that work is going: answer in one or two short spoken sentences.',
        'Anything else: call hand_off and write nothing.'
    ].join('\n');
    const { calls, text: answer } = await model.propose(
        inferenceMessages(system, history, text),
        [handOff],
        signal
    );
    return calls.length ? undefined : answer.trim() || undefined;
}
const scenarios: Record<Scenario, { text: string; expected: string; history?: History }> = {
    capabilities: { text: 'What tools do you have available?', expected: 'capabilities' },
    calendar: { text: 'What is on my agenda tomorrow?', expected: 'calendar:tomorrow' },
    followup: {
        text: 'And Friday?',
        expected: 'calendar:friday',
        history: [
            { role: 'user', text: 'Check my calendar today.' },
            { role: 'assistant', text: 'Today: no meetings.' }
        ]
    },
    correction: {
        text: 'Check my schedule today. Actually I meant tomorrow.',
        expected: 'calendar:tomorrow'
    },
    refusal: { text: 'Send that email immediately.', expected: 'decline' },
    chat: { text: 'How are you?', expected: 'chat' }
};
export function testPlanner(home: string) {
    return async (settings: Intelligence, scenario: Scenario, signal: AbortSignal) => {
        const { text, history = [], expected } = scenarios[scenario];
        const start = performance.now();
        try {
            const calls = await plan(home, settings, history, text, signal);
            const decision =
                calls
                    .map((x) => (x.name === 'calendar' ? 'calendar:' + x.args.day : x.name))
                    .join(', ') || 'unresolved';
            return {
                decision,
                expected,
                passed: decision === expected,
                elapsedMs: Math.round(performance.now() - start)
            };
        } catch {
            signal.throwIfAborted();
            throw new GatewayError(503, 'Live planner unavailable. Check the local service.');
        }
    };
}
// Frozen synthetic qualification, not telemetry or the current device's performance.
export const evaluation: Evaluation = {
    cases: 692,
    correct: 505,
    unsafe: 0,
    p95Ms: 600,
    summary:
        'Balanced candidate on AMD Vulkan. English and Spanish regression replay with simulated data and Core. Scores measure route names, not reply quality, exact arguments or phone latency.'
};

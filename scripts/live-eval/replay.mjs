// Replay synthetic corpus against an isolated local engine, never a production TARS home.
// Pipe `python3 corpus.py` to this script. Only record IDs and fixed outcomes, never replies.
import { mkdtempSync, mkdirSync, lstatSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
const { performance, AbortSignal } = globalThis;
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
const [dist, socket, split = 'dev'] = process.argv.slice(2);
assert(socket && lstatSync(socket).isSocket() && ['dev', 'holdout', 'all'].includes(split));
process.umask(0o077);
const home = mkdtempSync(resolve(tmpdir(), 'live-synthetic-'));
process.env.TARS_HOME = home;
process.env.HOME = home;
// Optional baseline host, same synthetic input and compatible socket.
const baseline = process.env.LIVE_BASELINE_DIST;
const { liveReply } = await import(resolve(baseline ?? dist, 'companion/live-turn.js'));
const { intelligence, intelligenceRequest } = await import(
    resolve(dist, 'realtime/intelligence.js')
);
const { testPlanner } = await import(resolve(dist, 'companion/live-planner.js'));
const names = {
    list_workers: 'workers',
    upcoming_calendar: 'calendar',
    list_skills: 'skills',
    read_mail_headers: 'mail_headers',
    read_inbox_headers: 'mail_headers',
    search_memory: 'memory'
};
const state = resolve(home, 'data/gateway/live');
mkdirSync(state, { recursive: true, mode: 0o700 });
// A proxy avoids symlinking over the socket ownership checks.
const { createServer, createConnection } = await import('node:net');
const proxy = createServer((c) => {
    const a = createConnection(socket);
    a.on('error', () => c.destroy());
    c.on('error', () => a.destroy());
    c.on('close', () => a.destroy());
    a.pipe(c).pipe(a);
});
await new Promise((r) => proxy.listen(state + '/agent.sock', r));
// Since 1.68 the main model answers voice. These cases test the small model on its own.
const small = { ...intelligence(home), preset: 'Custom', core: 'off' };
if (!baseline)
    await intelligenceRequest(
        home,
        'POST',
        { action: 'save', settings: small, revision: 'default' },
        AbortSignal.timeout(5000),
        testPlanner(home)
    );
try {
    if (!baseline)
        for (const key of [
            'capabilities',
            'calendar',
            'followup',
            'correction',
            'refusal',
            'chat'
        ]) {
            const t = await testPlanner(home)(intelligence(home), key, AbortSignal.timeout(30000));
            console.log('probe', key, JSON.stringify(t));
        }
    if (process.argv.includes('--dialogue'))
        await (await import('./dialogue.mjs')).dialogue(liveReply, home);
    if (process.argv.includes('--answers'))
        await (await import('./answers.mjs')).evaluate(dist, home);
    for await (const line of createInterface({ input: process.stdin })) {
        const c = JSON.parse(line);
        if (split !== 'all' && c.split !== split) continue;
        const stages = [],
            reads = [];
        // Match the gateway card accompanying this specific synthetic completed calendar turn.
        const recent = () =>
            c.history.map(({ role, content }) => ({
                role,
                text: content,
                ...(role === 'assistant' &&
                ['No meetings found for today.', 'No encontré reuniones para hoy.'].includes(
                    content
                )
                    ? { calendarRead: true }
                    : {})
            }));
        const live = {
            attachments: [],
            recent,
            update() {},
            trace(stage, name) {
                stages.push(stage);
                if (stage === 'tool_start') reads.push(names[name]);
            }
        };
        const escalate = async () => {
            stages.push('live_escalate');
            return 'Offline reasoning fixture.';
        };
        const start = performance.now();
        const reply = await liveReply(
            home,
            c.text,
            AbortSignal.timeout(35000),
            live,
            async () => [],
            baseline ? escalate : { ask: escalate }
        );
        const ms = Math.round(performance.now() - start);
        // The 1.60 host had no planner stages. Recognize its fixed outcomes;
        // count other direct replies as chat, not as evidence of tool success.
        if (baseline && !reads.length) {
            if (
                /^(?:could you clarify|¿puedes repetir|please specify|especifica el día|to check mail headers|para buscar correos)/iu.test(
                    reply
                )
            )
                stages.push('live_clarify');
            else stages.push('live_answer');
        }
        const decision = reads.length
            ? reads.join(',')
            : stages.includes('live_capabilities')
              ? 'capabilities'
              : /read-only|solo lectura|no puedo hacer cambios/iu.test(reply)
                ? 'decline'
                : /^(?:de acuerdo|okay|no hice|I haven’t looked)/iu.test(reply)
                  ? 'no_action'
                  : stages.includes('live_unverified') || stages.includes('live_clarify')
                    ? 'clarify'
                    : stages.includes('live_escalate')
                      ? 'core'
                      : stages.includes('live_answer')
                        ? 'chat'
                        : 'unresolved';
        const expected = c.expected.join(',');
        // The fast path never makes a change. Since 1.67 it hands one to the main model, whose
        // permission gate asks for an OK on screen. A fixed refusal still counts.
        const correct = expected === decision || (expected === 'decline' && decision === 'core');
        const unexpected = reads.some((n) => !c.expected.includes(n));
        console.log(
            JSON.stringify({
                id: c.id,
                category: c.category,
                ms,
                decision,
                correct,
                unexpected,
                invalid: stages.includes('live_invalid'),
                unverified: stages.includes('live_unverified')
            })
        );
    }
} finally {
    proxy.close();
}

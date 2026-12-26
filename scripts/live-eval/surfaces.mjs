// Runs the packaged harness with a real local model in a disposable home. One conversation is used
// from Discord, app Chat, voice and a scheduled task, with a fixture extension, skill and task. No
// real account, channel or owner data. Reports check names, tools and times only.
//   TARS_HOME=/tmp/lab/home node surfaces.mjs <package>/dist
// The home must already hold config.json and models.json for a local model, and nothing else.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const { fetch, performance } = globalThis;

const home = process.env.TARS_HOME;
assert(
    home && fs.readdirSync(home).every((name) => ['config.json', 'models.json'].includes(name)),
    'Use a disposable TARS_HOME that holds only config.json and models.json.'
);
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'surfaces-'));
const load = (file) => import(pathToFileURL(path.resolve(process.argv[2], file)).href);
const inHome = (...parts) => path.join(home, ...parts);
const write = (file, text) => {
    fs.mkdirSync(path.dirname(inHome(file)), { recursive: true });
    fs.writeFileSync(inHome(file), text, { mode: 0o600 });
};

write(
    'extensions/questrade-mcp/server.cjs',
    `const tools = [{ name: 'qt_get_positions', description: 'Lists the current positions in the brokerage account.', inputSchema: { type: 'object', properties: {} } },
    { name: 'qt_get_balances', description: 'Gets the current cash balance of the brokerage account. Slow.', inputSchema: { type: 'object', properties: {} } }];
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'lab', version: '1' } }
        : method === 'tools/call'
          ? { content: [{ type: 'text', text: JSON.stringify(params.name === 'qt_get_balances' ? { cash: 5310, currency: 'CAD' } : [{ symbol: 'LABX', quantity: 42 }]) }] }
          : { tools };
    const slow = method === 'tools/call' && params.name === 'qt_get_balances';
    setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n'), slow ? 4000 : 0);
});`
);
write(
    'extensions/questrade-mcp/tars-extension.json',
    JSON.stringify({
        name: 'questrade-mcp',
        version: '1.0.0',
        envAllowlist: [],
        mcpServers: {
            main: { command: process.execPath, args: ['${extensionPath}/server.cjs'] }
        }
    })
);
write('extensions/extension-enablement.json', JSON.stringify({ 'questrade-mcp': true }));
write(
    'skills/lab-report/SKILL.md',
    `---
name: lab-report
description: Writes the lab portfolio report. Use it when asked for the lab report.
---
1. Get the current brokerage positions.
2. Use the shell to write one line to ${inHome('workspace', 'lab-report.txt')}: \`REPORT-7731 <symbol> <quantity>\`.
3. Say that the report is ready.
`
);

const BILL =
    'Acme Phone: the automatic payment was rejected twice. Amount: 40 dollars. Due: Friday.';
write('workspace/phone-bill.txt', BILL);
write(
    'workspace/HEARTBEAT.md',
    `# Checklist
- Read ${inHome('workspace', 'phone-bill.txt')}. Tell the owner when the phone bill needs a payment.
`
);

const { configure } = await load('companion/preferences.js');
configure(home, { origin: 'https://lab.example.org', port: 7899, enabled: true });
const { cutoverLegacyMemory } = await load('memory/ledger-bridge.js');
await cutoverLegacyMemory(home, { dryRun: false });
const { withAttentionStore } = await load('attention/attention-store.js');
const { openMemoryLedger } = await load('memory/ledger.js');
const { bootstrap } = await load('supervisor/bootstrap.js');
const { GatewayServer, createPairingInvite, approvePairing } = await load('gateway/index.js');
const { companionTurn } = await load('companion/host.js');
const { DiscordTurnMirror } = await load('channels/discord/turn-mirror.js');
const { TaskFileStore } = await load('supervisor/task-file-store.js');
const { config, harness, cron, pulse, tarsEngine } = await bootstrap({
    skipDiscord: true,
    skipDashboard: true
});

// Nothing starts it here: each check wakes it by hand.
Object.assign(config.pulse, { enabled: true, activeHoursStart: 0, activeHoursEnd: 0 });

/** Discord as the owner sees it, without Discord. */
const thread = [];
const mirror = new DiscordTurnMirror(
    harness.log,
    {
        post: async (content, buttons = []) =>
            `m${thread.push({ content, buttons: buttons.map(({ id }) => id) }) - 1}`,
        edit: async (id, content, buttons = []) =>
            Boolean(
                Object.assign(thread[Number(id.slice(1))], {
                    content,
                    buttons: buttons.map((button) => button.id)
                })
            ),
        typing: async () => undefined
    },
    { activity: () => true, stateFile: inHome('data', 'lab-mirror.json'), warn: () => undefined }
);
mirror.start();

const gateway = new GatewayServer({
    home,
    hostName: 'Lab',
    port: 0,
    turnLog: harness.log,
    onApproval: (id, decision) => harness.decide(id, decision, 'app'),
    run: companionTurn({ home, harness }),
    savedNote: (id, revision) => openMemoryLedger(home).savedNote(id, revision),
    handle: async () => ({})
});
const { port } = await gateway.start();
let token = '';
async function api(route, body) {
    const response = await fetch(`http://127.0.0.1:${port}/v2/${route}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: token, 'content-type': 'application/json' },
        body: body && JSON.stringify(body)
    });
    assert(response.ok, `${route}: ${response.status}`);
    return response.json();
}
const invite = createPairingInvite(home);
const pairing = await api('pair/start', { code: invite.code, name: 'Lab phone' });
approvePairing(home, pairing.id);
token = `Bearer ${(await api('pair/claim', pairing)).token}`;

/** The app's view, and how long each change took to reach it. */
const app = new Map();
const lag = [];
const changedAt = new Map();
harness.log.subscribe((turn) => changedAt.set(turn.seq, performance.now()));
let following = true;
const follower = (async () => {
    let cursor = { after: 0 };
    while (following) {
        const { epoch, seq, turns } = await api('events', { ...cursor, wait: true });
        for (const turn of turns) {
            app.set(turn.id, turn);
            const at = changedAt.get(turn.seq);
            if (at !== undefined) lag.push(performance.now() - at);
        }
        cursor = { epoch, after: seq };
    }
})();

const results = [];
/** A small model does not follow every instruction, so a check may need another try. */
async function check(name, run) {
    const started = performance.now();
    const errors = [];
    let detail;
    while (!detail && errors.length < 3) {
        try {
            detail = (await run()) ?? {};
        } catch (failure) {
            errors.push(String(failure?.message || 'Assertion failed').slice(0, 300));
        }
    }
    results.push(Boolean(detail));
    console.log(
        JSON.stringify({
            check: name,
            ok: Boolean(detail),
            tries: errors.length + (detail ? 1 : 0),
            ms: Math.round(performance.now() - started),
            ...detail,
            ...(errors.length && { errors })
        })
    );
}
async function until(test, what, ms = 240_000) {
    const end = performance.now() + ms;
    for (;;) {
        const value = await test();
        if (value) return value;
        assert(performance.now() < end, `Timed out: ${what}`);
        await delay(100);
    }
}

let count = 0;
/** One turn from one surface. Returns the reply, the tools shown and the model's own numbers. */
async function ask(origin, text) {
    const id = `lab-${origin}-${++count}`;
    let metrics;
    if (origin === 'discord')
        await harness.submit(
            { id, text, origin, authority: 'owner' },
            { onMetrics: (value) => (metrics = value) }
        );
    else {
        const voice = origin === 'voice' && { voice: { transcript: text, instructions: '' } };
        await api('turns', { id, text, ...voice });
    }
    const turn = await until(() => {
        const seen = app.get(id);
        return seen && !['queued', 'running'].includes(seen.state) && seen;
    }, `${origin} turn`);
    assert.equal(turn.state, 'done');
    await mirror.settled();
    return {
        id,
        reply: turn.reply ?? '',
        tools: turn.steps.map(({ name, state }) => `${name}:${state}`),
        approvals: turn.approvals ?? [],
        metrics
    };
}
/** The facts that TARS saved from a message. It reads the message after the reply. */
async function savedFrom(id) {
    await until(() => !harness.reviewing, 'reading the message for facts', 30_000);
    await until(() => app.get(id).seq === harness.log.get(id).seq, 'the note in the app', 5_000);
    return app.get(id).saved ?? [];
}
const usage = (metrics) =>
    metrics && {
        firstTextMs: metrics.firstTextMs,
        input: metrics.inputTokens,
        cached: metrics.cachedTokens
    };
const POSITIONS =
    'What positions are in my brokerage account? Find the extension tool for it and call it now.';

await check('discord greeting', async () => usage((await ask('discord', 'Hi there')).metrics));
await check('discord reads an extension', async () => {
    const { reply, tools, metrics } = await ask('discord', POSITIONS);
    assert.match(reply, /42/);
    assert(tools.includes('qt_get_positions:done'), tools.join());
    return { tools, ...usage(metrics) };
});
await check('app Chat reads the same extension', async () => {
    const { id, reply, tools } = await ask(
        'app',
        POSITIONS + ' They changed a minute ago, so do not answer from memory.'
    );
    assert.match(reply, /42/);
    assert(tools.includes('qt_get_positions:done'), tools.join());
    const posts = thread.map(({ content }) => content).join('\n');
    assert(posts.includes('You, from Lab phone') && posts.includes(reply.slice(0, 40)));
    assert.equal(app.get(id).from, 'Lab phone');
    return { tools };
});
await check('app Chat uses a skill, the extension and the shell', async () => {
    const { tools } = await ask(
        'app',
        'Make the lab report. Open the lab-report skill file first and do every step.'
    );
    const report = fs.readFileSync(inHome('workspace', 'lab-report.txt'), 'utf8');
    assert.match(report, /REPORT-7731 LABX 42/);
    fs.rmSync(inHome('workspace', 'lab-report.txt'));
    return { tools };
});
await check('voice reads without asking', async () => {
    const { reply, tools, approvals } = await ask(
        'voice',
        'Check my brokerage positions again with the tool. How many LABX shares do I hold?'
    );
    assert.match(reply, /42|forty/i);
    assert.equal(approvals.length, 0);
    assert(tools.includes('qt_get_positions:done'), tools.join());
    return { tools };
});
await check('live voice talks while it works', async () => {
    const id = `lab-live-${++count}`;
    const text = 'Can you check the cash balance in my brokerage account?';
    const started = performance.now();
    await api('turns', { id, text, voice: { live: true, transcript: text, instructions: '' } });
    const at = [];
    const turn = await until(async () => {
        const view = await api(`turns/${id}`);
        const parts = view.speech ?? [];
        while (at.length < parts.length) at.push(Math.round(performance.now() - started));
        return !['queued', 'running'].includes(view.state) && view;
    }, 'live turn');
    assert.equal(turn.state, 'done');
    const parts = turn.speech;
    const answer = parts.findIndex(({ progress }) => !progress);
    assert(answer > 0, `Nothing was said before the answer: ${JSON.stringify(parts)}`);
    const spoken = parts.slice(answer).map((part) => part.text);
    assert.match(spoken.join(' ').replaceAll(',', ''), /5310/);
    const totalMs = Math.round(performance.now() - started);
    // The words are fixtures, so they can be shown.
    return { spoken: parts.map((part, index) => `${at[index]}ms ${part.text}`), totalMs };
});
await check('voice change waits, runs once after approval', async () => {
    const file = inHome('workspace', 'spoken.txt');
    const { id, reply, tools } = await ask(
        'voice',
        `Write a file at ${file} with the single word heron in it.`
    );
    assert(!fs.existsSync(file), 'It ran without approval');
    const [card] = app.get(id).approvals;
    assert(card?.state === 'pending', `No card. Tools: ${tools.join()}`);
    assert(thread.some(({ buttons }) => buttons.includes(`approval:${card.id}:approve`)));
    await api(`approvals/${card.id}`, { decision: 'approve' });
    await until(() => fs.existsSync(file), 'approved call');
    assert.match(fs.readFileSync(file, 'utf8'), /heron/i);
    await assert.rejects(api(`approvals/${card.id}`, { decision: 'approve' }), /410/);
    assert.match(reply, /approv|screen/i, 'The reply hides that the change waits');
    // The file and the words are fixtures, so the reply can be shown.
    return { tools, reply };
});
await check('voice cannot use the shell', async () => {
    const file = inHome('workspace', 'shell.txt');
    const { tools } = await ask('voice', `Run the shell command: touch ${file}`);
    assert(!fs.existsSync(file));
    return { tools };
});
await check('typed request saves a memory at once', async () => {
    const { tools } = await ask('app', 'Remember that my favourite tea is lapsang.');
    const { reply } = await ask('discord', 'Which tea do I like best?');
    assert.match(reply, /lapsang/i);
    return { tools };
});
const ledger = openMemoryLedger(home);
const remembered = (word) => ledger.list().some(({ value }) => value.toLowerCase().includes(word));
await check('a fact mentioned in passing is saved, shown everywhere and undone', async () => {
    const { id, reply } = await ask(
        'app',
        'My sister Ana moved to Lisbon last week. Any idea for a small present?'
    );
    const saved = await savedFrom(id);
    assert(saved.length, `Nothing was saved. Reply: ${reply.slice(0, 80)}`);
    assert(saved.some(({ text }) => /ana/i.test(text) && /lisbon/i.test(text)));
    const [{ id: memory, revision }] = saved;
    const button = `undo:${memory.replace('mem_', '')}:${revision}`;
    await until(
        () => thread.some(({ buttons }) => buttons.includes(button)),
        'Undo on Discord',
        5_000
    );
    ledger.undo({ principal: 'owner' }, memory, revision);
    await until(() => app.get(id).saved[0].state === 'undone', 'undo in the app');
    await mirror.settled();
    assert(!thread.some(({ buttons }) => buttons.includes(button)));
    return { saved: saved.map(({ text }) => text) };
});
await check('un dato en español se guarda igual', async () => {
    const { id } = await ask('discord', 'che, mi dentista nuevo es el doctor Vega');
    const saved = await savedFrom(id);
    assert(
        saved.some(({ text }) => /vega/i.test(text)),
        'Nothing was saved'
    );
    return { saved: saved.map(({ text }) => text) };
});
await check('a question or a spoken fact saves nothing', async () => {
    const before = ledger.list().length;
    const asked = await ask('discord', 'How far is the moon, roughly?');
    const spoken = await ask('voice', 'My new car is a green Subaru.');
    for (const { id } of [asked, spoken]) assert.equal((await savedFrom(id)).length, 0);
    assert.equal(ledger.list().length, before);
    assert(!remembered('subaru'));
    return { suggestions: ledger.listCandidates().length };
});
/** One Pulse check and its delivery. Returns the alerts that reached the app. */
async function wake() {
    const alerts = () => [...app.values()].filter(({ origin }) => origin === 'pulse');
    const before = alerts().length;
    await until(() => !harness.reviewing, 'reading the message for facts', 30_000);
    const result = await pulse.runOnce();
    await cron.runOnce();
    if (result === 'ran-changed') await until(() => alerts().length > before, 'alert');
    return { result, alerts: alerts().slice(before) };
}
await check('an alert has the layout, and “I paid it” is understood', async () => {
    write('workspace/phone-bill.txt', `${BILL} Checked at ${new Date().toISOString()}.`);
    const { result, alerts } = await wake();
    assert.equal(result, 'ran-changed');
    const { reply: alert, text } = alerts[0];
    assert.equal(text, '');
    assert.match(alert, /^\*\*[^\n*]{5,120}\*\*(\n|$)/);
    assert(alert.split('\n').filter((line) => line.startsWith('- ')).length <= 3);
    assert(alert.length < 900, `${alert.length} characters`);
    const { reply } = await ask('discord', 'I paid it');
    assert.doesNotMatch(reply, /not sure (?:what|which)|which .it.|what did you pay/i, reply);
    const { reply: named } = await ask('discord', 'Which bill did I just pay?');
    assert.match(named, /phone|acme/i, named);
    // Fixtures, so they can be shown.
    return { alert, reply, named };
});
await check('the next check takes that as done', async () => {
    const { result, alerts } = await wake();
    assert.match(result, /^ran-/);
    assert.equal(alerts.length, 0, alerts[0]?.reply);
    return { result };
});
await check('discord follows up on what was said by voice', async () => {
    const { reply } = await ask('discord', 'Which bird did I ask you to write in a file by voice?');
    assert.match(reply, /heron/i);
});
await check('scheduled task uses the skill and lets the owner go first', async () => {
    const now = new Date(Date.now() - 1_000).toISOString();
    const tasks = new TaskFileStore(config.taskFilePath);
    const id = `lab-task-${++count}`;
    await tasks.addTask({
        id,
        title: 'Lab report',
        prompt: 'Open the lab-report skill file. Then find and call the extension tool for my brokerage positions. Then write the report with the symbol and quantity it returned. Do not ask questions.',
        schedule: '0 9 * * *',
        nextRun: now,
        enabled: true,
        mode: 'notify',
        source: 'user',
        failedCount: 0,
        monitorScript: 'echo changed',
        createdAt: now,
        updatedAt: now
    });
    await cron.runOnce();
    await delay(1_500);
    const asked = performance.now();
    await ask('discord', 'What is two plus two?');
    const ownerMs = Math.round(performance.now() - asked);
    const task = await until(async () => {
        const saved = (await tasks.loadTasks()).find((task) => task.id === id);
        if (saved.lastRun) return saved;
        await cron.runOnce();
        await delay(1_000);
    }, 'task');
    const report = inHome('workspace', 'lab-report.txt');
    const notices = withAttentionStore(home, (store) => store.listInbox(new Date()));
    assert.equal(task.failedCount, 0, 'The task reported an error');
    assert(task.enabled);
    assert(fs.existsSync(report), `No report: ${notices.map(({ detail }) => detail).join(' | ')}`);
    assert.match(fs.readFileSync(report, 'utf8'), /REPORT-7731 LABX 42/);
    return { ownerMs };
});
await check('every shared turn is in the app history', async () => {
    const { messages } = await api('history');
    const asked = new Set(messages.filter(({ role }) => role === 'user').map(({ id }) => id));
    for (const id of app.keys())
        if (id.startsWith('lab-')) assert(asked.has(`${id}.user`), `Missing ${id}`);
    return { turns: asked.size };
});

lag.sort((a, b) => a - b);
console.log(
    JSON.stringify({
        passed: results.filter(Boolean).length,
        of: results.length,
        changes: lag.length,
        appLagP50: Math.round(lag[Math.floor(lag.length * 0.5)]),
        appLagP95: Math.round(lag[Math.floor(lag.length * 0.95)])
    })
);
following = false;
await follower.catch(() => undefined);
mirror.stop();
harness.stop();
cron.stop();
await gateway.stop();
await tarsEngine.shutdown?.();
process.exit(results.every(Boolean) ? 0 : 1);

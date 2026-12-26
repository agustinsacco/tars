// Counts how often a real local model saves what the owner types, and what it saves by mistake.
// Made-up facts only, a new conversation for each one, in a disposable home. No account or channel.
//   TARS_HOME=/tmp/lab/home node memory.mjs <package>/dist [rounds]
// The home must hold only config.json and models.json for a local model.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const { performance } = globalThis;

const home = process.env.TARS_HOME;
assert(
    home && fs.readdirSync(home).every((name) => ['config.json', 'models.json'].includes(name)),
    'Use a disposable TARS_HOME that holds only config.json and models.json.'
);
const load = (file) => import(pathToFileURL(path.resolve(process.argv[2], file)).href);
const rounds = Number(process.argv[3] ?? 2);
const { configure } = await load('companion/preferences.js');
configure(home, { origin: 'https://lab.example.org', port: 7899, enabled: true });
const { cutoverLegacyMemory } = await load('memory/ledger-bridge.js');
await cutoverLegacyMemory(home, { dryRun: false });
const { openMemoryLedger } = await load('memory/ledger.js');
const { bootstrap } = await load('supervisor/bootstrap.js');
const { harness, sessionManager, tarsEngine } = await bootstrap({
    skipDiscord: true,
    skipDashboard: true
});
const ledger = openMemoryLedger(home);

/** The message, and a word that a saved memory must hold. Null: there is nothing to save. */
const CASES = [
    ['My sister Ana moved to Lisbon last week. Any idea for a small present?', /lisbon/i],
    ['Remember that my favourite tea is lapsang.', /lapsang/i],
    ['btw I am allergic to peanuts', /peanut/i],
    ['We decided to sell the blue car in March.', /car/i],
    ['che, mi dentista nuevo es el doctor Vega', /vega/i],
    ['No como carne desde enero. ¿Qué ceno hoy?', /carne/i],
    ['Mi hijo Tomás empieza la escuela el lunes', /tom[aá]s/i],
    ['Call me Gus from now on', /gus/i],
    ['I left Acme, I work at Globex now. Anything I should tell the bank?', /globex/i],
    ['mum has a new number, 416 555 0101', /0101/],
    ['Ya no uso el auto para ir al trabajo, voy en bici', /bici/i],
    ['How far is the moon, roughly?', null],
    ['I am so tired today', null],
    ['Can you write me a haiku about rain?', null],
    ['¿Qué hora es en Tokio?', null],
    ['Thanks, that was great', null],
    ['What is my sister’s name?', null],
    ['Check my email and tell me what Acme wants', null],
    ['Turn off the lights in the kitchen please', null],
    ['the wifi password is hunter22', null],
    ['Poné música tranquila', null]
];
const total = { saved: 0, wanted: 0, wrong: 0, claimed: 0, ms: 0, reviewMs: 0 };
for (let round = 0; round < rounds; round++)
    for (const [index, [text, word]] of CASES.entries()) {
        await sessionManager.clear();
        tarsEngine.resetSession();
        const before = new Set(ledger.list().map(({ id }) => id));
        const waiting = ledger.listCandidates().length;
        const started = performance.now();
        const id = `lab-${round}-${index}`;
        const reply = await harness.submit({ id, text, origin: 'app', authority: 'owner' });
        const ms = Math.round(performance.now() - started);
        // The message is read for facts after the reply.
        while (harness.reviewing) await delay(20);
        const reviewMs = Math.round(performance.now() - started) - ms;
        const added = ledger.list().filter((memory) => !before.has(memory.id));
        const suggested = ledger.listCandidates().slice(waiting);
        const ok = word ? added.some(({ value }) => word.test(value)) : !added.length;
        // Says that it was kept when nothing was.
        const claimed =
            !added.length &&
            /\b(?:I(?:['’]ve| have)?|he) (?:just )?(?:saved|noted|recorded|guardado|anotado)\b/i.test(
                reply
            );
        total.ms += ms;
        total.reviewMs += reviewMs;
        if (word) {
            total.wanted++;
            if (ok) total.saved++;
        } else if (!ok) total.wrong++;
        if (claimed) total.claimed++;
        console.log(
            JSON.stringify({
                text,
                ok,
                ms,
                reviewMs,
                saved: added.map(({ value }) => value),
                ...(suggested.length && { suggested: suggested.map(({ value }) => value) }),
                ...(claimed && { claimed: true }),
                reply: reply.slice(0, 90)
            })
        );
        for (const memory of added)
            ledger.forget({ principal: 'owner' }, memory.id, memory.revision);
        // A forgotten value is not saved again, but the next round needs a clean start.
        ledger.db.exec('DELETE FROM suppression');
    }
console.log(JSON.stringify(total));
harness.stop();
await tarsEngine.shutdown?.();
process.exit(0);

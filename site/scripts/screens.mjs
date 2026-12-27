// Pictures of the real app for the guide. The owner, the host and every message are made up.
// Build apps/web first, then: node scripts/screens.mjs [output folder]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';

const web = resolve(process.env.TARS_WEB_DIR ?? join(import.meta.dirname, '../../apps/web'));
const out = resolve(process.argv[2] ?? join(import.meta.dirname, '../src/assets'));
const { chromium } = createRequire(join(web, 'package.json'))('@playwright/test');
const sharp = createRequire(process.env.SHARP_FROM ?? import.meta.url)('sharp');
const day = '2027-04-13';
const at = (time) => `${day}T${time}:00Z`;

const ask = (id, time, text, more) => ({
    id: `${id}.user`,
    role: 'user',
    text,
    at: at(time),
    ...more
});
const reply = (id, time, text, more) => ({
    id: `${id}.assistant`,
    role: 'assistant',
    text,
    at: at(time),
    ...more
});
const tool = (name, label, elapsedMs, more) => ({ name, label, state: 'done', elapsedMs, ...more });

const calendar = [
    ask('today-0001', '08:02', 'What’s on today?', { origin: 'discord' }),
    reply(
        'today-0001',
        '08:02',
        'Two things. Design review at 10:00, and lunch with Ana at 12:30.',
        { tools: [tool('upcoming_calendar', 'Calendar', 1240)] }
    )
];
const tasks = [
    ['reminder', 'notify', '10:10', 'Water the seedlings'],
    ['agent', 'action-required', '13:30', 'Check the calendar for overlaps'],
    ['reminder', 'notify', '17:00', 'Pick up the prints'],
    ['agent', 'on-change', '18:30', 'Newest backup, in one line']
].map(([kind, mode, time, title], i) => ({
    id: `example-${i}`,
    enabled: true,
    kind,
    mode,
    title,
    prompt: title,
    schedule: at(time),
    nextRun: at(time)
}));

const shots = {
    'phone-conversation': {
        history: [
            ...calendar,
            ask('ana-000001', '08:03', 'Remind me at 12 to leave for lunch.'),
            reply('ana-000001', '08:03', 'Set. I’ll remind you at 12:00.', {
                tools: [tool('manage_tasks', 'Tasks', 90)]
            })
        ]
    },
    memory: {
        history: [
            ask('rome-00001', '08:10', 'We finally moved to Rome last week!'),
            reply(
                'rome-00001',
                '08:10',
                'Welcome to Rome. I’ll use Rome for weather and travel times.',
                {
                    saved: [
                        {
                            id: 'memory-example',
                            revision: 1,
                            text: 'Moved to Rome',
                            was: 'Lives in Paris',
                            state: 'saved'
                        }
                    ]
                }
            )
        ]
    },
    alert: {
        history: [
            reply(
                'alert-0001',
                '09:30',
                '**The backup disk is 91% full**\n\n- 120 GB free of 1.4 TB\n- It grew 40 GB this week\n\nDelete old snapshots, or tell me which to keep.',
                { origin: 'pulse' }
            ),
            ask('alert-0002', '09:34', 'Keep the last ten.'),
            reply(
                'alert-0002',
                '09:35',
                'Done. Ten snapshots kept, 38% of the disk is free again.',
                {
                    tools: [tool('bash', 'Shell', 5230, { detail: 'ls -t /backup/snapshots' })]
                }
            )
        ]
    },
    approval: {
        history: [],
        turns: [
            {
                seq: 1,
                id: 'campsite-1',
                origin: 'voice',
                at: at('08:20'),
                text: 'Move my morning reminder to nine.',
                state: 'done',
                steps: [],
                reply: 'It’s ready. Approve it on your screen.',
                finishedAt: at('08:20'),
                approvals: [
                    {
                        id: 'approval-1',
                        label: 'Tasks',
                        detail: `manage_tasks\n${JSON.stringify(
                            { action: 'modify', id: 'morning', schedule: '0 9 * * *' },
                            null,
                            2
                        )}`,
                        expiresAt: at('08:30'),
                        state: 'pending'
                    }
                ]
            }
        ]
    },
    // Cut above the timing panel, whose numbers would be made up.
    live: { history: [], live: true, cut: 640 },
    'desktop-calendar': { history: calendar, desktop: true, open: 'Calendar' }
};

// The browser loads the audio worklet itself, so the files need a real server.
const types = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.css': 'text/css'
};
const server = createServer(({ url }, response) => {
    const path = url === '/' ? '/index.html' : new URL(url, 'http://host').pathname;
    try {
        const body = readFileSync(join(web, 'dist', path));
        response.setHeader('content-type', types[extname(path)] ?? 'application/octet-stream');
        response.end(body);
    } catch {
        response.writeHead(404).end();
    }
});
await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
const origin = `http://127.0.0.1:${server.address().port}`;

const wanted = process.env.SHOTS?.split(',') ?? Object.keys(shots);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    args: ['--autoplay-policy=no-user-gesture-required']
});
try {
    for (const name of wanted) {
        const shot = shots[name];
        const page = await browser.newPage({
            viewport: shot.desktop ? { width: 1140, height: 760 } : { width: 390, height: 844 },
            deviceScaleFactor: 2,
            locale: 'en-GB',
            timezoneId: 'UTC',
            reducedMotion: 'reduce',
            serviceWorkers: 'block'
        });
        const problems = [];
        page.on('pageerror', (error) => problems.push(error.message));
        // Voice needs a running clock.
        if (!shot.live) await page.clock.setFixedTime(new Date(at('09:41')));
        await page.addInitScript(() => {
            sessionStorage.setItem(
                'tars.session',
                JSON.stringify({ fingerprint: 'example', token: 'example', deviceId: 'web' })
            );
            navigator.mediaDevices.getUserMedia = async () => {
                const audio = new AudioContext();
                await audio.resume();
                return audio.createMediaStreamDestination().stream;
            };
        });
        const answers = {
            hello: { version: 2, fingerprint: 'example', host: 'Studio' },
            settings: {
                name: 'TARS',
                tone: 'Dry',
                detail: 'Short',
                zone: 'UTC',
                model: 'Local',
                models: ['Local'],
                connections: []
            },
            history: { messages: shot.history, more: false },
            inbox: { items: [] },
            activity: { available: true, workers: [] },
            calendar: {
                tasks,
                events: [],
                sources: [
                    {
                        provider: 'google',
                        name: 'Google',
                        status: 'ready',
                        operations: ['calendar'],
                        complete: true
                    }
                ]
            },
            'realtime/status': { available: true, stream: 2, language: 'auto', pauseMs: 820 },
            'realtime/start': { id: '2e82525d-1398-4815-9b46-8426f26e441e' },
            'realtime/ticket': { ticket: Buffer.alloc(32, 1).toString('base64url') },
            'realtime/stop': { stopped: true },
            diagnostics: {}
        };
        let polls = 0;
        await page.route('**/v2/**', async (route) => {
            const { pathname } = new URL(route.request().url());
            if (pathname === '/v2/events') {
                // The host holds later requests until something changes.
                if (polls++) return;
                return route.fulfill({
                    json: { epoch: 'example', seq: 1, reset: true, turns: shot.turns ?? [] }
                });
            }
            const json = answers[pathname.slice(4)];
            return json ? route.fulfill({ json }) : route.fulfill({ status: 404, json: {} });
        });
        await page.routeWebSocket('**/v2/realtime/socket', (socket) => {
            let open = false;
            socket.onMessage((raw) => {
                if (!open) {
                    open = true;
                    return socket.send(JSON.stringify({ ready: true }));
                }
                const { seq } = JSON.parse(String(raw));
                const partial = 'What’s on my calendar tomorrow, and do I have';
                socket.send(JSON.stringify({ seq, pcm: '', ms: 51, speaking: true, partial }));
            });
        });
        await page.goto(origin);
        const start = page.getByRole('button', { name: 'Start voice conversation', exact: true });
        await start.waitFor();
        if (shot.open) await page.getByRole('button', { name: shot.open, exact: true }).click();
        if (shot.live) {
            await start.click();
            await page.getByText('do I have').first().waitFor();
        }
        const last = shot.history.at(-1)?.text.split('\n')[0].replaceAll('*', '');
        if (last && !shot.open) await page.getByText(last).first().waitFor();
        if (shot.turns) await page.getByRole('button', { name: 'Approve' }).waitFor();
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(400);
        assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth),
            page.viewportSize().width
        );
        assert.deepEqual(problems, []);
        const png = await page.screenshot({
            animations: 'disabled',
            ...(shot.cut && { clip: { x: 0, y: 0, width: 390, height: shot.cut } })
        });
        await sharp(png)
            .webp({ quality: 88 })
            .toFile(join(out, `${name}.webp`));
        if (process.env.PNG) await sharp(png).toFile(join(out, `${name}.png`));
        await page.close();
        console.log(name);
    }
} finally {
    await browser.close();
    server.close();
}

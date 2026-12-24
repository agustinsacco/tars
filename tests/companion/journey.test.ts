// npm run build:web && node --import tsx --test tests/companion/journey.test.ts
// Set COMPANION_SCREENSHOTS to a temporary directory to keep QA captures.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exerciseDuplex, lookupAnswer, simulatedVoice, spokenLookup } from './duplex.js';
import type { Harness } from '../../src/harness/harness.js';
import type { EngineRunOptions } from '../../src/harness/tars-engine.js';
import type { TarsEvent } from '../../src/types/index.js';
import { chromium, expect, type Browser, type Page } from 'playwright/test';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const composer = (page: Page) => page.getByRole('textbox', { name: /^Message Tars$/i });
const question = 'Which trail should I take?';
const answer = 'Try the lakeside loop. It is a short walk with a great view.';
const slowQuestion = 'Plan a longer hike.';
const fileQuestion = 'What is on this packing list?';
const privateNote = 'Remember that I prefer the ridge trail.';
const reminder = 'Remind me in 10 minutes to pack the map.';
const discordQuestion = 'Is the trail open today?';
const spokenRequest = 'Add a task to book the campsite.';

async function capture(page: Page, name: string) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
        page.viewportSize()!.width
    );
    const directory = process.env.COMPANION_SCREENSHOTS;
    if (directory) {
        await page.screenshot({ path: join(directory, `${name}.png`), animations: 'disabled' });
    }
}

async function pair(page: Page, origin: string, home: string, name: string) {
    const { createPairingInvite, listPendingPairings, approvePairing } =
        await import('../../src/gateway/index.js');
    const invite = createPairingInvite(home);
    await page.goto(origin);
    await expect(page.getByText(invite.fingerprint)).toBeVisible();
    await page.getByLabel('Device name').fill(name);
    await page.getByLabel('Pairing code').fill(invite.code.replace('-', ''));
    const [claim] = await Promise.all([
        page.waitForResponse(`${origin}/v2/pair/claim`),
        page.getByText('Fingerprint matches').click()
    ]);
    expect(await claim.json()).toEqual({ pending: true });
    const requests = listPendingPairings(home);
    expect(requests).toMatchObject([{ name }]);
    await expect(page.getByText(`${name} · ${requests[0].id}`)).toBeVisible();
    await expect(composer(page)).toHaveCount(0);
    approvePairing(home, requests[0].id);
    await expect(composer(page)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Conversation' })).toBeVisible();
    await expect(page.getByRole('navigation').getByText('Inbox')).toBeVisible();
}

async function send(page: Page, text: string) {
    await composer(page).fill(text);
    await button(page, 'Send message').click();
}

type CompanionCall = { text: string; isPrivate: boolean; signal: AbortSignal };

async function exerciseTurns(phone: Page, origin: string, calls: CompanionCall[]) {
    await capture(phone, 'phone-talk');

    const submissions: string[] = [];
    phone.on('request', (request) => {
        if (request.url() === `${origin}/v2/turns` && request.method() === 'POST') {
            submissions.push(request.postDataJSON().text);
        }
    });
    await phone.context().setOffline(true);
    await expect(phone.getByText(/Tap to reconnect/)).toBeVisible();
    await composer(phone).fill(question);
    await expect(button(phone, 'Send message')).toBeDisabled();
    await phone.context().setOffline(false);
    await expect(button(phone, 'Send message')).toBeEnabled();
    await expect(composer(phone)).toHaveValue(question);
    expect(submissions).toEqual([]);
    await button(phone, 'Send message').click();
    await expect(phone.getByText(answer)).toBeVisible();

    // Reopening an admitted turn must resume polling by ID, never repeat the POST.
    await send(phone, slowQuestion);
    await expect.poll(() => calls.length).toBe(2);
    await expect(phone.getByRole('status').filter({ hasText: 'Plan route' })).toBeVisible();
    await phone.reload();
    await expect(phone.getByRole('status').filter({ hasText: 'Plan route' })).toBeVisible();
    await button(phone, 'Cancel work').click();
    await expect(phone.getByText('Turn cancelled.')).toBeVisible();
    expect(submissions).toEqual([question, slowQuestion]);
    expect(calls[1].signal.aborted).toBe(true);

    await button(phone, 'Privacy and scope').click();
    await phone.getByRole('switch').click();
    await send(phone, privateNote);
    await expect(phone.getByText('Private reply.')).toBeVisible();
    await expect(phone.getByText(answer)).toHaveCount(0);
    await phone.reload();
    const [receipt] = await Promise.all([
        phone.waitForResponse(`${origin}/v2/turns`),
        send(phone, reminder)
    ]);
    await expect(phone.getByText('I will remind you to pack the map.')).toBeVisible();
    await expect(phone.getByText(privateNote)).toHaveCount(0);
    await capture(phone, 'phone-conversation');
    expect(calls).toMatchObject([
        { text: question, isPrivate: false },
        { text: slowQuestion, isPrivate: false },
        { text: privateNote, isPrivate: true },
        { text: reminder, isPrivate: false }
    ]);

    // Retry the exact admission against the real gateway. The second device must see one task.
    expect(receipt.status()).toBe(202);
    const replay = await phone.evaluate(async (body) => {
        const { token } = JSON.parse(sessionStorage.getItem('tars.session')!);
        const response = await fetch('/v2/turns', {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body
        });
        return { status: response.status, receipt: await response.json() };
    }, receipt.request().postData()!);
    expect(replay).toEqual({
        status: 200,
        receipt: { id: (await receipt.json()).id, state: 'done' }
    });
}

/** A turn sent from Discord and a change asked for by voice, watched on two devices at once. */
async function followEverywhere(pages: Page[], harness: Harness, release: () => void) {
    const running = harness.submit({
        id: 'discord_900',
        text: discordQuestion,
        origin: 'discord',
        authority: 'owner'
    });
    for (const page of pages) {
        const live = page.locator('.chatLive');
        await expect(page.locator('.chatMine').filter({ hasText: discordQuestion })).toContainText(
            'Discord'
        );
        await expect(live).toContainText('trail-status --today');
        await expect(live).toContainText('Running');
    }
    release();
    expect(await running).toBe('The trail is open.');
    for (const page of pages) {
        await expect(page.getByText('The trail is open.')).toBeVisible();
        await expect(page.locator('.chatLive')).toHaveCount(0);
        await expect(page.getByRole('button', { name: /^Used 1 tool: Shell, / })).toBeVisible();
    }

    await harness.submit({
        id: 'voice_900',
        text: spokenRequest,
        origin: 'voice',
        authority: 'spoken'
    });
    const cards = pages.map((page) => page.getByRole('region', { name: 'Needs your OK' }));
    for (const card of cards) await expect(card).toContainText('Book the campsite');
    await cards[1].getByRole('button', { name: 'Approve' }).click();
    for (const [index, page] of pages.entries()) {
        await expect(cards[index]).toHaveCount(0);
        await expect(page.getByText('Done. Campsite task added.')).toHaveCount(1);
    }
}

async function reviewOnDesktop(desktop: Page) {
    await expect(desktop.getByText('pack the map', { exact: true })).toBeVisible();
    await capture(desktop, 'desktop-talk');
    await expect(desktop.getByRole('region', { name: 'Conversation' })).toBeVisible();
    await expect(desktop.getByText(answer)).toBeVisible();
    await expect(desktop.getByText('supplies.txt', { exact: true }).first()).toBeVisible();
    await expect(desktop.locator('strong').filter({ hasText: 'Packed:' })).toBeVisible();
    await expect(desktop.getByText(reminder)).toHaveCount(1);
    await expect(desktop.getByText(privateNote)).toHaveCount(0);
    await expect(desktop.getByText('Private reply.')).toHaveCount(0);
    await capture(desktop, 'desktop-conversation');
    await button(desktop, 'Calendar').click();
    await button(desktop, 'All tasks').click();
    const main = desktop.getByRole('main');
    await expect(main.getByText('pack the map', { exact: true })).toBeVisible();
    await expect(main.getByText(/reminder · notify/)).toHaveCount(1);
    await capture(desktop, 'desktop-calendar');

    await desktop.getByRole('navigation').getByText('Inbox').click();
    await main.getByText('Review trip itinerary').click();
    await button(desktop, 'Review & approve once').click();
    await capture(desktop, 'desktop-review');
    await button(desktop, 'Confirm approval').click();
    await expect(main.getByText(/approved ·/)).toBeVisible();
}

async function manageMemory(desktop: Page) {
    await desktop.getByText('Review & edit').click();
    await expect(desktop.getByText('No matching memories.')).toBeVisible();
    await button(desktop, 'Add memory').click();
    await desktop.getByLabel('What to remember').fill('I hike on Fridays.');
    await button(desktop, 'Save memory').click();
    await desktop.getByText('I hike on Fridays.').click();
    await desktop.getByLabel('New wording').fill('I hike on Sundays.');
    await button(desktop, 'Save correction').click();
    await desktop.getByText('I hike on Sundays.').click();
    await expect(desktop.getByText('I hike on Fridays.')).toBeVisible();
    await capture(desktop, 'desktop-memory');
    await button(desktop, 'Forget').click();
    await button(desktop, 'Confirm forgetting').click();
    await expect(desktop.getByText('No matching memories.')).toBeVisible();
    await button(desktop, 'Close').click();
}

test('two paired browsers share durable companion state but not private turns', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'tars-companion-'));
    const originalHome = process.env.TARS_HOME;
    process.env.TARS_HOME = home;
    t.after(() => {
        if (originalHome === undefined) delete process.env.TARS_HOME;
        else process.env.TARS_HOME = originalHome;
        rmSync(home, { recursive: true, force: true });
    });
    mkdirSync(join(home, 'data'));
    // Load host modules only after isolating the workspace, including import-time paths.
    const { GatewayServer, listGatewayDevices, resolveWebRoot } =
        await import('../../src/gateway/index.js');
    const { companionRoutes, companionTurn } = await import('../../src/companion/host.js');
    const { Harness } = await import('../../src/harness/harness.js');
    const { Supervisor } = await import('../../src/harness/supervisor.js');
    const { RunCancelledError } = await import('../../src/harness/tars-engine.js');
    const { handleAttention, putAttentionItem } =
        await import('../../src/attention/attention-service.js');
    const { closeMemoryLedgers } = await import('../../src/memory/ledger.js');
    const webRoot = resolveWebRoot();
    expect(webRoot, 'Run npm run build:web before the journey').not.toBeNull();
    putAttentionItem(home, {
        id: 'trail-review',
        title: 'Review trip itinerary',
        detail: 'Confirm the lakeside route for the hiking group.',
        requiresApproval: true,
        at: new Date().toISOString()
    });
    const calls: CompanionCall[] = [];
    let finishFile!: () => void;
    const fileReady = new Promise<void>((resolve) => {
        finishFile = resolve;
    });
    let openTrail!: () => void;
    const trailReady = new Promise<void>((resolve) => {
        openTrail = resolve;
    });
    // Only the model is simulated. Order, permissions, approvals and sync are the real ones.
    async function run(
        text: string,
        emit: (event: TarsEvent) => unknown,
        _session: string,
        _attachments: unknown,
        _status: unknown,
        { signal, recallWorkspace, files, gate }: EngineRunOptions
    ) {
        const isPrivate = recallWorkspace === false;
        const say = async (content: string) => {
            await emit({ type: 'text', role: 'assistant', content });
            await emit({ type: 'done' });
            return content;
        };
        if (text === discordQuestion) {
            const call = { callId: 'trail', toolName: 'bash' };
            await emit({ type: 'thought', content: 'Hidden reasoning' });
            await emit({
                type: 'tool_call',
                ...call,
                toolArgs: { command: 'trail-status --today' }
            });
            await trailReady;
            await emit({ type: 'tool_response', ...call, content: 'open' });
            return say('The trail is open.');
        }
        if (text === spokenLookup) {
            const call = { callId: 'mail', toolName: 'read_inbox_headers' };
            expect(await gate!({ id: 'mail', name: call.toolName, args: {} })).toBeUndefined();
            await emit({ type: 'tool_call', ...call, toolArgs: {} });
            await emit({ type: 'tool_response', ...call, content: '2 headers' });
            return say(lookupAnswer);
        }
        if (text === spokenRequest) {
            const args = { action: 'create', title: 'Book the campsite' };
            const refused = await gate!({ id: 'task', name: 'manage_tasks', args });
            expect(refused).toContain('Not done yet');
            return say('It is waiting for your OK.');
        }
        calls.push({ text, signal: signal!, isPrivate });
        if (text === reminder) {
            const start = new Date(Date.now() + 600_000).toISOString();
            await handleAttention(home, 'POST', '/v2/calendar', {
                title: 'pack the map',
                prompt: 'pack the map',
                schedule: start,
                kind: 'reminder',
                mode: 'notify'
            });
            return say('I will remind you to pack the map.');
        }
        if (text === fileQuestion) {
            expect(files?.[0]).toMatchObject({ name: 'supplies.txt', mime: 'text/plain' });
            expect(Buffer.from(files![0].data, 'base64').toString()).toContain('Compass');
            await emit({ type: 'text', role: 'assistant', content: 'Checking supplies ' });
            await fileReady;
            return say('**Packed:** compass and water.');
        }
        if (text === slowQuestion) {
            await emit({
                type: 'tool_call',
                callId: 'route',
                toolName: 'plan_route',
                toolArgs: {}
            });
            return new Promise<string>((_, reject) => {
                signal!.addEventListener('abort', () => reject(new RunCancelledError()), {
                    once: true
                });
            });
        }
        return say(isPrivate ? 'Private reply.' : answer);
    }
    const engine = {
        run,
        turnContext: () => '',
        compressSession: async () => false,
        refreshSystemInstruction: () => undefined,
        executeApproved: async () => ({ text: 'Campsite task added.', failed: false }),
        appendExchange: async () => undefined
    };
    const sessions = {
        load: async () => 'shared-session',
        save: async () => undefined,
        updateUsage: async () => undefined,
        touchActivity: async () => undefined,
        needsCompression: () => false,
        recordCompression: async () => undefined
    };
    const harness = new Harness(
        new Supervisor(engine as never, sessions as never),
        engine as never
    );
    const options = { home, harness, model: 'Local', listWorkers: async () => [] };
    const { Diagnostics } = await import('../../src/gateway/diagnostics.js');
    const { RealtimeSessions } = await import('../../src/realtime/session.js');
    const diagnostics = new Diagnostics(home);
    const realtime = new RealtimeSessions(home, () => () => {});
    const voice = await simulatedVoice(home);
    const gateway = new GatewayServer({
        home,
        diagnostics,
        webRoot,
        hostName: 'Basecamp',
        port: 0,
        run: companionTurn(options),
        turnLog: harness.log,
        onApproval: (id, decision) => harness.decide(id, decision, 'app'),
        stream: realtime,
        handle: companionRoutes(options, { realtime, diagnostics })
    });
    let browser: Browser | undefined;
    try {
        const { port } = await gateway.start();
        const origin = `http://127.0.0.1:${port}`;
        browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
        const phone = await browser.newPage({
            viewport: { width: 390, height: 844 },
            isMobile: true,
            hasTouch: true
        });
        const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const errors: string[] = [];
        for (const page of [phone, desktop]) {
            page.setDefaultTimeout(8000);
            page.on('pageerror', (error) => errors.push(error.message));
        }
        await pair(phone, origin, home, 'Trail phone');
        await exerciseDuplex(phone, voice);
        expect(calls).toHaveLength(0);
        await exerciseTurns(phone, origin, calls);
        await composer(phone).evaluate((field) => {
            const data = new DataTransfer();
            data.items.add(new File(['Compass and water'], 'supplies.txt', { type: 'text/plain' }));
            field.dispatchEvent(
                new ClipboardEvent('paste', {
                    bubbles: true,
                    cancelable: true,
                    clipboardData: data
                })
            );
        });
        await expect(phone.getByText('supplies.txt', { exact: true }).first()).toBeVisible();
        await send(phone, fileQuestion);
        try {
            await expect(
                phone.getByText('Checking supplies', { exact: false }).first()
            ).toBeVisible();
        } finally {
            finishFile();
        }
        await expect(phone.locator('strong').filter({ hasText: 'Packed:' })).toBeVisible();
        await capture(phone, 'phone-attachment');
        await pair(desktop, origin, home, 'Basecamp computer');
        await followEverywhere([phone, desktop], harness, openTrail);
        await reviewOnDesktop(desktop);
        await manageMemory(desktop);

        await button(desktop, 'Basecamp').click();
        await desktop.getByText('Trail phone').click();
        await button(desktop, 'Revoke device').click();
        await expect(desktop.getByText('Basecamp computer')).toBeVisible();
        expect(listGatewayDevices(home)).toMatchObject([{ name: 'Basecamp computer' }]);
        // The phone is waiting for updates, so it locks at once, without a reload.
        await expect(phone.getByLabel('Pairing code')).toBeVisible();
        expect(await phone.evaluate(() => sessionStorage.getItem('tars.session') === null)).toBe(
            true
        );
        expect(errors).toEqual([]);
    } finally {
        finishFile();
        openTrail();
        await browser?.close();
        realtime.stop();
        await gateway.stop();
        await voice.close();
        harness.stop();
        diagnostics.close();
        closeMemoryLedgers();
    }
});

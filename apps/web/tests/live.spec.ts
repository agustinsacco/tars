import { test, expect, type Page } from '@playwright/test';

const host = { version: 2, host: 'Stark', fingerprint: 'ABCD-4567' };
const session = { deviceId: 'phone', token: 'ephemeral.test', fingerprint: host.fingerprint };
const settings = {
    name: 'Tars',
    tone: 'Dry',
    detail: 'Short',
    quiet: false,
    zone: 'UTC',
    model: 'Local',
    models: ['Local'],
    connections: []
};
const at = new Date().toISOString();
interface Turn {
    id: string;
    [key: string]: unknown;
}

/** A host whose turns the test moves along, as Discord or another device would. */
async function boot(page: Page) {
    const turns = new Map<string, Turn & { seq: number }>();
    const posts: { path: string; body: unknown }[] = [];
    const state = {
        seq: 0,
        epoch: 'one',
        history: [] as Record<string, unknown>[],
        historyReads: 0,
        fail: false
    };
    let wake = () => {};
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(
        (session) => sessionStorage.setItem('tars.session', JSON.stringify(session)),
        session
    );
    await page.route('**/v2/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname.slice(4);
        const json = (json: unknown) => route.fulfill({ json }).catch(() => {});
        if (path === 'events') {
            const { epoch, after, wait } = request.postDataJSON();
            if (state.fail) return route.abort();
            if (wait && epoch === state.epoch && after === state.seq)
                await new Promise<void>((resolve) => {
                    wake = resolve;
                    setTimeout(resolve, 8000);
                });
            const reset = epoch !== state.epoch;
            return json({
                epoch: state.epoch,
                seq: state.seq,
                reset,
                turns: [...turns.values()].filter(({ seq }) => reset || seq > after)
            });
        }
        if (request.method() === 'POST') posts.push({ path, body: request.postDataJSON() });
        if (path === 'hello') return json(host);
        if (path === 'realtime/status') return json({ available: false });
        if (path === 'studio/status') return route.fulfill({ status: 404, json: {} });
        if (path === 'settings') return json(settings);
        if (path === 'history') {
            state.historyReads++;
            return json({ messages: state.history });
        }
        if (path === 'activity') return json({ available: true, workers: [] });
        if (path === 'inbox') return json({ items: [] });
        return json({});
    });
    function put(turn: Turn) {
        turns.set(turn.id, {
            origin: 'discord',
            at,
            state: 'running',
            steps: [],
            ...turns.get(turn.id),
            ...turn,
            seq: ++state.seq
        });
        wake();
    }
    await page.goto('/');
    await expect(page.getByLabel('Message Tars')).toBeVisible();
    return { put, state, posts, errors, turns, wake: () => wake() };
}

const shell = { id: 's1', name: 'bash', label: 'Shell', detail: 'git log -3', elapsedMs: 40 };
const web = { id: 's2', name: 'web_search', label: 'Web search', detail: 'weather', elapsedMs: 9 };

test('a Discord turn appears live, with its thinking, every tool and its reply', async ({
    page
}) => {
    const { put, state, errors } = await boot(page);
    await page.getByLabel('Message Tars').fill('A draft I am still writing');
    put({ id: 'discord_1', text: 'What changed today?', thinking: true, activity: 'Thinking…' });
    const chat = page.getByRole('region', { name: 'Conversation' });
    await expect(chat.locator('.chatMine')).toContainText('What changed today?');
    await expect(chat.locator('.chatMine .chatSurface')).toHaveText('Discord');
    const live = chat.locator('.chatLive');
    await expect(live.getByRole('status')).toHaveText('Thinking…');

    const steps = Array.from({ length: 14 }, (_, index) => ({
        ...shell,
        id: `s${index}`,
        detail: `step ${index}`,
        state: 'done'
    }));
    put({
        id: 'discord_1',
        thinking: false,
        activity: 'Web search…',
        steps: [...steps, { ...web, id: 'last', state: 'running' }]
    });
    // Nothing scrolls out of a short window: all fifteen calls stay listed.
    await expect(live.locator('.toolCard')).toHaveCount(15);
    await expect(live.getByRole('button', { name: /^Using Web search…/ })).toBeVisible();
    put({ id: 'discord_1', partial: 'Three commits so' });
    await expect(live.getByText('Three commits so')).toBeVisible();

    const reads = state.historyReads;
    put({
        id: 'discord_1',
        state: 'done',
        partial: undefined,
        reply: 'Three commits.',
        finishedAt: at,
        steps: [...steps, { ...web, id: 'last', state: 'done' }]
    });
    await expect(live).toHaveCount(0);
    await expect(chat.getByText('Three commits.', { exact: true })).toBeVisible();
    await expect(
        chat.getByRole('button', { name: /^Used 15 tools: Shell, Web search, / })
    ).toBeVisible();
    await expect.poll(() => state.historyReads).toBeGreaterThan(reads);
    await expect(chat.locator('article')).toHaveCount(2);
    await expect(page.getByLabel('Message Tars')).toHaveValue('A draft I am still writing');
    expect(errors).toEqual([]);
});

test('an alert stands on its own, and a saved fact can be undone under the reply', async ({
    page
}) => {
    const { put, state, posts, errors } = await boot(page);
    const chat = page.getByRole('region', { name: 'Conversation' });
    put({
        id: 'alert_1',
        origin: 'pulse',
        text: '',
        state: 'done',
        reply: '**Acme Phone rejected your payment**\n\n- The bill is 40 dollars.\n\n**Next:** Pay it on their site.'
    });
    const alert = chat.locator('article').first();
    await expect(alert.locator('.chatSurface')).toHaveText('Alert');
    await expect(alert.locator('strong').first()).toHaveText('Acme Phone rejected your payment');
    await expect(alert.getByRole('listitem')).toHaveText('The bill is 40 dollars.');
    await expect(chat.locator('.chatMine')).toHaveCount(0);

    const id = 'mem_3f0c9f43-9a55-4c1e-8c1f-0123456789ab';
    const was = 'Lives in Paris';
    const note = { id, revision: 2, text: 'Moved to Rome', state: 'saved', was };
    const turn = { id: 'discord_7', text: 'I moved to Rome', state: 'done', reply: 'Nice.' };
    put({ ...turn, saved: [note] });
    const list = chat.getByRole('list', { name: 'Saved to memory' });
    await expect(list).toContainText('Saved Moved to Rome');
    await expect(list).toContainText('Before: Lives in Paris');
    const undo = list.getByRole('button', { name: 'Undo: Moved to Rome' });
    const box = await undo.boundingBox();
    expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
    await undo.click();
    await expect(list).toHaveText('Undone Not kept in memory');
    expect(posts).toContainEqual({ path: `memory/${id}/undo`, body: { revision: 2 } });
    await expect(undo).toHaveCount(0);

    // The host says the same after a reload, also when it was undone in Discord.
    const undone = [{ id, revision: 2, text: '', state: 'undone' }];
    put({ ...turn, saved: undone });
    state.history = [
        { id: 'alert_1.assistant', role: 'assistant', text: '**The bill**', at, origin: 'pulse' },
        { id: 'discord_7.user', role: 'user', text: 'I moved to Rome', at, origin: 'discord' },
        {
            id: 'discord_7.assistant',
            role: 'assistant',
            text: 'Nice.',
            at,
            saved: undone
        }
    ];
    await page.reload();
    await expect(list).toHaveText('Undone Not kept in memory');
    await expect(chat.locator('article')).toHaveCount(3);
    await expect(chat.locator('article').first().locator('.chatSurface')).toHaveText('Alert');
    expect(errors).toEqual([]);
});

test('any device can stop a turn, and the conversation says it was stopped', async ({ page }) => {
    const { put, posts } = await boot(page);
    put({
        id: 'voice_1',
        origin: 'voice',
        text: 'Read my notes',
        activity: 'Shell…',
        steps: [{ ...shell, state: 'running' }]
    });
    put({ id: 'relay_1', origin: 'relay', from: 'Agent on bee1', text: 'Hello', state: 'queued' });
    await expect(page.locator('.chatRelayed')).toContainText('Agent on bee1');
    await expect(page.locator('.chatLive').nth(1)).toContainText('Waiting its turn…');
    await page.locator('.chatLive').first().getByRole('button', { name: 'Stop' }).click();
    await expect.poll(() => posts.map(({ path }) => path)).toContain('turns/voice_1/cancel');
    put({ id: 'voice_1', state: 'cancelled', steps: [{ ...shell, state: 'cancelled' }] });
    await expect(page.getByText('Stopped before a reply.')).toBeVisible();
    await expect(page.locator('.chatLive')).toHaveCount(1);
    await expect(page.getByRole('button', { name: /^Used 1 tool: Shell/ })).toBeVisible();
});

test('a change that needs an OK shows exactly what will run, once', async ({ page }) => {
    const { put, posts } = await boot(page);
    const approval = {
        id: '3f0c9f43-9a55-4c1e-8c1f-0123456789ab',
        label: 'Tasks',
        detail: 'manage_tasks\n{\n  "action": "create",\n  "title": "Call Ana"\n}',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        state: 'pending'
    };
    put({
        id: 'voice_2',
        origin: 'voice',
        text: 'Remind me to call Ana',
        state: 'done',
        reply: 'It is waiting on your screen.',
        finishedAt: at,
        approvals: [approval]
    });
    const card = page.getByRole('region', { name: 'Needs your OK' });
    await expect(card).toContainText('"title": "Call Ana"');
    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(card.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await expect(card.getByRole('button', { name: 'Decline' })).toBeDisabled();
    expect(posts.filter(({ path }) => path.startsWith('approvals/'))).toEqual([
        { path: `approvals/${approval.id}`, body: { decision: 'approve' } }
    ]);
    put({ id: 'voice_2', approvals: [{ ...approval, state: 'approved' }] });
    await expect(card).toHaveCount(0);

    // Answered on Discord: the card leaves here too, and the turn keeps the result.
    const second = { ...approval, id: '3f0c9f43-9a55-4c1e-8c1f-0123456789ac' };
    put({ id: 'voice_2', approvals: [second] });
    await expect(card).toBeVisible();
    put({ id: 'voice_2', approvals: [{ ...second, state: 'declined' }] });
    await expect(card).toHaveCount(0);
    await expect(page.getByText('Tasks · Declined')).toBeVisible();
});

test('a dropped connection or a host restart resumes without a duplicate or a gap', async ({
    page
}) => {
    const { put, state, turns, wake } = await boot(page);
    put({ id: 'discord_2', text: 'First question', activity: 'Working…' });
    await expect(page.locator('.chatLive')).toHaveCount(1);
    state.fail = true;
    put({ id: 'discord_2', state: 'done', reply: 'First answer', finishedAt: at });
    // Losing the update stream alone never reports the host as offline.
    await page.waitForTimeout(700);
    await expect(page.getByText(/Offline ·/)).toHaveCount(0);
    state.fail = false;
    await expect(page.getByText('First answer')).toBeVisible();

    state.history = [
        { id: 'discord_2.user', role: 'user', text: 'First question', at, origin: 'discord' },
        { id: 'discord_2.assistant', role: 'assistant', text: 'First answer', at }
    ];
    turns.clear();
    state.epoch = 'two';
    state.seq = 0;
    wake();
    put({ id: 'discord_3', text: 'After the restart' });
    await expect(page.getByText('After the restart')).toBeVisible();
    await expect(page.getByText('First answer')).toHaveCount(1);
    await expect(page.locator('.chatMine')).toHaveCount(2);
});

test('private chat shows nothing from the shared conversation', async ({ page }) => {
    const { put } = await boot(page);
    put({ id: 'discord_4', text: 'Shared question' });
    await expect(page.getByText('Shared question')).toBeVisible();
    await page.getByRole('button', { name: 'Privacy and scope' }).click();
    await page.getByRole('switch', { name: /Private conversation/ }).click();
    await expect(page.getByRole('heading', { name: 'Private chat' })).toBeVisible();
    await expect(page.getByText('Shared question')).toHaveCount(0);
    await expect(page.locator('.chatLive')).toHaveCount(0);
});

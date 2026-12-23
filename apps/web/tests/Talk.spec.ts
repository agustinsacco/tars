import { expect, test, type Page } from '@playwright/test';
import type { Attachment, Message, Turn } from '../src/api';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const field = (page: Page) => page.getByLabel('Message Tars');
const row = (id: string, text: string): Message => ({
    role: 'assistant',
    id,
    text,
    at: '2026-04-06T10:00:00Z'
});

async function open(page: Page, messages: Message[] = []) {
    const host = { version: 2, host: 'Test host', fingerprint: 'ABCD-EFGH' };
    await page.addInitScript((fingerprint) => {
        sessionStorage.setItem(
            'tars.session',
            JSON.stringify({ token: 'test', deviceId: 'web', fingerprint })
        );
        Object.defineProperty(navigator, 'clipboard', {
            value: {
                writeText: async (text: string) => {
                    document.title = text;
                }
            }
        });
    }, host.fingerprint);
    const history: { before?: string; query?: string }[] = [];
    const turns: { id: string; text: string; attachments?: Attachment[] }[] = [];
    const turn: Turn = { id: '', state: 'running', text: '' };
    await page.route('**/v2/**', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        expect(url.search).toBe('');
        const path = url.pathname.slice(4);
        const reply = (json: unknown) => route.fulfill({ json });
        if (path === 'hello') return reply(host);
        if (path === 'settings') return reply({ name: 'Tars', zone: 'UTC' });
        if (path === 'inbox') return reply({ items: [] });
        if (path === 'calendar') return reply({ tasks: [], events: [] });
        if (path === 'history') {
            if (req.method() === 'GET') return reply({ messages: messages.slice(-8) });
            const { before, query } = req.postDataJSON();
            history.push(req.postDataJSON());
            const end = before ? messages.findIndex((m) => m.id === before) : messages.length;
            const matches = messages
                .slice(0, end)
                .filter((m) => !query || m.text.toLowerCase().includes(query.toLowerCase()));
            return reply({ messages: matches.slice(-2), more: matches.length > 2 });
        }
        if (path === 'turns') {
            const body = req.postDataJSON();
            turns.push(body);
            turn.id = body.id;
            return reply({ id: turn.id, state: 'queued' });
        }
        if (path === `turns/${turn.id}`) return reply(turn);
        return route.fulfill({ status: 404, json: {} });
    });
    await page.goto('/');
    await expect(page.getByRole('region', { name: 'Conversation' })).toBeVisible();
    return { history, turns, turn };
}

test('Timeline keeps the reading position across pages, jumps to latest and searches older messages by POST', async ({
    page
}) => {
    const messages = Array.from({ length: 15 }, (_, i) =>
        row(String(i), `${i < 5 ? 'Orion' : 'Update'} #${i}`)
    );
    const { history } = await open(page, messages);
    const list = page.getByRole('region', { name: 'Conversation' });
    const latest = page.getByText('Update #14');
    await expect(latest).toBeInViewport();
    await list.evaluate((el) => {
        el.scrollTop = 0;
    });
    await expect(button(page, 'Jump to latest')).toBeVisible();
    const top = () => page.getByText('Update #7').evaluate((el) => el.getBoundingClientRect().top);
    const anchor = await top();
    await button(page, 'Load older messages').click();
    await expect(page.getByText('Update #5')).toHaveCount(1);
    expect(history).toEqual([{ before: '7' }]);
    expect(Math.abs((await top()) - anchor)).toBeLessThan(2);
    await button(page, 'Jump to latest').click();
    await expect(latest).toBeInViewport();
    await button(page, 'Search messages').click();
    const search = page.getByRole('searchbox');
    await search.fill('orion');
    await expect(page.getByText('Orion #4')).toBeVisible();
    await expect(latest).toHaveCount(0);
    await button(page, 'Load older matches').click();
    await expect(page.getByText('Orion #1')).toHaveCount(1);
    expect(history.slice(1)).toEqual([{ query: 'orion' }, { query: 'orion', before: '3' }]);
    await search.fill('not found');
    await expect(page.getByText('No matching messages.')).toBeVisible();
    await search.press('Escape');
    await expect(latest).toBeInViewport();
});

test('Reply details disclose only known processing paths and elapsed time on demand', async ({
    page
}) => {
    const reply = (id: string, route: string, elapsedMs = 42) => ({
        ...row(id, `Answer ${id}`),
        provenance: { route, elapsedMs, raw: 'sensitive metadata' }
    });
    const { turn } = await open(page, [
        row('old', 'Older host'),
        reply('unknown', 'secret route'),
        reply('invalid', 'core', -1),
        { ...reply('mine', 'core'), role: 'user' },
        reply('local', 'local'),
        reply('model', 'gemma'),
        reply('directHandoff', 'escalation'),
        reply('handoff', 'gemma_escalation')
    ]);
    const summaries = page.locator('summary', { hasText: 'Reply details' });
    await expect(summaries).toHaveCount(4);
    const local = page.getByText(/Only rule-based steps/);
    await expect(local).toBeHidden();
    await summaries.first().focus();
    await page.keyboard.press('Enter');
    await expect(local).toBeVisible();
    await expect(page.getByText('Host time including queue: 42 ms').first()).toBeVisible();
    await page.keyboard.press('Space');
    await expect(local).toBeHidden();
    await summaries.nth(1).click();
    await expect(page.getByText('Local · Live requested Gemma inference.')).toBeVisible();
    await summaries.nth(2).click();
    await expect(page.getByText('Live requested escalation to Core.')).toBeVisible();
    await summaries.last().click();
    await expect(page.getByText(/then escalation to Core/)).toBeVisible();
    await expect(page.getByText(/secret route|sensitive metadata/)).toHaveCount(0);
    Object.assign(turn, {
        state: 'done',
        text: 'New reply',
        provenance: { route: 'core', elapsedMs: 80 }
    });
    await field(page).fill('New question');
    await field(page).press('Enter');
    await expect(summaries).toHaveCount(5);
    await summaries.last().click();
    await expect(page.getByText('Core processed this turn.')).toBeVisible();
    await expect(page.getByText('Host time including queue: 80 ms')).toBeVisible();
});

test('Markdown renders GFM, omits unsafe resources and supports copy and multiline quote', async ({
    page
}) => {
    const text = [
        '**Plan**',
        '',
        '| Task | Owner |',
        '|---|---|',
        '| Check | Tars |',
        '',
        '```js',
        'const n = 2;',
        '```',
        '',
        '[Go](https://example.invalid) [Bad](javascript:alert(1)) [Local](/v2/hello)',
        '',
        '![Tracking](https://example.invalid/pixel)',
        '',
        '<img src="/pixel" onerror="alert(1)" />'
    ].join('\n');
    const requests: string[] = [];
    await page.route('**/pixel', (r) => {
        requests.push(r.request().url());
        return r.abort();
    });
    await open(page, [row('1', 'One\nTwo'), row('2', text)]);
    const article = page.getByRole('article').last();
    await expect(article.getByRole('cell', { name: 'Check' })).toBeVisible();
    await expect(article.getByRole('link')).toHaveCount(1);
    await expect(article.getByRole('link')).toHaveAttribute('rel', /noreferrer/);
    await expect(article.locator('img:not([alt=""])')).toHaveCount(0);
    expect(requests).toEqual([]);
    await button(page, 'Copy code').click();
    await expect(page).toHaveTitle('const n = 2;');
    await button(page, 'Copy message').first().click();
    await expect(page).toHaveTitle('One Two');
    await field(page).fill('Draft');
    await button(page, 'Quote message').first().click();
    await expect(field(page)).toHaveValue('Draft\n\n> One\n> Two\n\n');
    await expect(field(page)).toBeFocused();
    for (const width of [320, 720, 1280]) {
        await page.setViewportSize({ width, height: 780 });
        expect(
            await page.getByRole('region').evaluate((el) => el.scrollWidth - el.clientWidth)
        ).toBe(0);
        await expect(button(page, 'Send message')).toBeInViewport();
    }
});

test('Composer expands, respects IME and Shift+Enter, and shows cumulative live Markdown without pulling readers down', async ({
    page
}) => {
    const { turn, turns } = await open(
        page,
        Array.from({ length: 8 }, (_, i) => row(String(i), `Saved ${i}`))
    );
    const input = field(page);
    const height = () => input.evaluate((el) => el.clientHeight);
    const initial = await height();
    await input.fill('One');
    await input.press('Shift+Enter');
    await input.pressSequentially('Two');
    expect(await height()).toBeGreaterThan(initial);
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(input).toHaveValue('One\nTwo');
    expect(turns).toEqual([]);
    turn.partial = '**Working**';
    turn.activity = 'Reading notes';
    await input.press('Enter');
    await expect(page.locator('strong', { hasText: 'Working' })).toBeInViewport();
    await expect(page.getByText('Reading notes')).toBeVisible();
    expect(turns).toMatchObject([{ text: 'One\nTwo' }]);
    const region = page.getByRole('region', { name: 'Conversation' });
    await region.evaluate((el) => {
        el.scrollTop = 0;
    });
    await expect(button(page, 'Jump to latest')).toBeVisible();
    turn.partial += '\n\n' + 'More detail. '.repeat(100);
    await expect(page.getByText(/More detail/)).toHaveCount(1);
    await expect(page.getByText('Saved 0')).toBeInViewport();
    await button(page, 'Jump to latest').click();
    turn.state = 'done';
    turn.text = '**Finished**';
    await expect(page.locator('strong', { hasText: 'Finished' })).toBeInViewport();
    await expect(page.getByText('Working')).toHaveCount(0);
});

test('Composer accepts file selection, drop and paste; sends only retained attachments, then clears on scope change', async ({
    page
}) => {
    const { turns, turn, history } = await open(page);
    await button(page, 'Add to message').click();
    await expect(button(page, 'Dictate a message')).toBeVisible();
    await expect(page.locator('input[capture="environment"]')).toHaveAttribute('accept', 'image/*');
    await expect(page.locator('input[accept="image/*"][multiple]')).toHaveCount(1);
    const chooser = page.waitForEvent('filechooser');
    await button(page, 'Choose files').click();
    await (
        await chooser
    ).setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('one') });
    await expect(button(page, 'Remove notes.txt')).toBeVisible();
    await button(page, 'Preview notes.txt').click();
    await expect(page.getByRole('dialog').getByText('one', { exact: true })).toBeVisible();
    await button(page, 'Close').click();
    expect(turns).toEqual([]);
    for (const action of ['paste', 'drop']) {
        await field(page).evaluate((el, action) => {
            const data = new DataTransfer();
            data.items.add(new File([action], `${action}.txt`, { type: 'text/plain' }));
            el.dispatchEvent(
                action === 'drop'
                    ? new DragEvent('drop', { bubbles: true, dataTransfer: data })
                    : new ClipboardEvent('paste', { bubbles: true, clipboardData: data })
            );
        }, action);
        await expect(button(page, `Remove ${action}.txt`)).toBeVisible();
    }
    await button(page, 'Remove paste.txt').click();
    turn.state = 'done';
    turn.text = 'Reviewed';
    Object.assign(turn, { provenance: { route: 'core', elapsedMs: 123 } });
    await button(page, 'Send message').click();
    await expect(page.getByText('Reviewed')).toBeVisible();
    await expect(page.getByText('Reply details')).toHaveCount(0);
    expect(turns).toMatchObject([
        {
            text: 'Please review the attached files.',
            attachments: [
                { name: 'notes.txt', mime: 'text/plain', data: 'b25l' },
                { name: 'drop.txt', mime: 'text/plain', data: 'ZHJvcA==' }
            ]
        }
    ]);
    await expect(button(page, 'Remove notes.txt')).toHaveCount(0);
    await expect(page.getByRole('article').getByText('notes.txt')).toBeVisible();
    const files = page.locator('input[accept*=".pdf"]');
    await files.setInputFiles({
        name: 'draft.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('personal')
    });
    await expect(button(page, 'Remove draft.txt')).toBeVisible();
    await button(page, 'Privacy and scope').click();
    await page.getByRole('switch').click();
    await expect(page.getByRole('region', { name: 'Conversation' })).toBeVisible();
    await expect(button(page, 'Search messages')).toHaveCount(0);
    await expect(page.getByText('notes.txt')).toHaveCount(0);
    await expect(page.getByText('draft.txt')).toHaveCount(0);
    await expect(button(page, 'Load older messages')).toHaveCount(0);
    await field(page).fill('Private message');
    await field(page).press('Enter');
    await expect(page.getByText('Reviewed')).toBeVisible();
    await expect(page.getByText('Reply details')).toHaveCount(0);
    expect(history).toEqual([]);
});

test('Composer dismisses its menu in place and reports invalid attachments without losing the draft', async ({
    page
}) => {
    const { turns } = await open(page);
    await field(page).fill('Keep this draft');
    await button(page, 'Add to message').click();
    await expect(button(page, 'Take a photo')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Conversation' })).toBeVisible();
    await page.locator('input[accept*=".pdf"]').setInputFiles(
        Array.from({ length: 5 }, (_, i) => ({
            name: `${i}.txt`,
            mimeType: 'text/plain',
            buffer: Buffer.from('a')
        }))
    );
    await expect(page.getByRole('alert')).toBeVisible();
    await button(page, 'Dismiss attachment error').click();
    await expect(field(page)).toHaveValue('Keep this draft');
    await expect(page.getByRole('group', { name: 'Attachments' })).toHaveCount(0);
    expect(turns).toEqual([]);
});

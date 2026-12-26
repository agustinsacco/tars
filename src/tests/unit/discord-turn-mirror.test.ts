import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    activityLines,
    activityPages,
    DiscordTurnMirror,
    type MirrorButton
} from '../../channels/discord/turn-mirror.js';
import { TurnLog, type ApprovalView, type ToolStep } from '../../harness/turn-log.js';

/** The owner's direct message as Discord would show it. */
class FakeThread {
    readonly messages: { id: string; content: string; buttons: string[] }[] = [];
    edits = 0;
    typed = 0;
    failures = 0;
    async post(content: string, buttons: readonly MirrorButton[] = []) {
        if (this.failures-- > 0) throw new Error('Discord is unavailable');
        const id = `m${this.messages.length}`;
        this.messages.push({ id, content, buttons: buttons.map((button) => button.id) });
        return id;
    }
    async edit(id: string, content: string, buttons: readonly MirrorButton[] = []) {
        if (this.failures-- > 0) throw new Error('Discord is unavailable');
        this.edits++;
        const message = this.messages.find((candidate) => candidate.id === id);
        if (!message) return false;
        Object.assign(message, { content, buttons: buttons.map((button) => button.id) });
        return true;
    }
    async typing() {
        this.typed++;
    }
}

const step = (id: string, over: Partial<ToolStep> = {}) => ({
    id,
    name: 'web_search',
    label: 'Web search',
    state: 'done' as const,
    ...over
});

describe('DiscordTurnMirror', () => {
    let home: string;
    let log: TurnLog;
    let thread: FakeThread;
    let mirror: DiscordTurnMirror;
    const warn = vi.fn();
    const activity = vi.fn(() => true);

    const create = () =>
        new DiscordTurnMirror(log, thread, {
            activity,
            withhold: (reply) => reply.includes('123 Example Way'),
            stateFile: path.join(home, 'data', 'mirror.json'),
            warn
        });
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        activity.mockReturnValue(true);
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-mirror-'));
        log = new TurnLog();
        thread = new FakeThread();
        mirror = create();
        mirror.start();
    });
    afterEach(() => {
        mirror.stop();
        vi.useRealTimers();
        fs.rmSync(home, { recursive: true, force: true });
    });
    const flush = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
    const shown = () => thread.messages.map(({ content }) => content);

    it('repeats an app turn in Discord: the words, the work and the answer', async () => {
        const turn = log.open({
            id: 'a',
            origin: 'app',
            from: 'Pixel',
            text: 'What is new?\nToday',
            files: [{ name: 'photo.png', mime: 'image/png' }]
        });
        turn.start();
        await flush();
        expect(shown()).toEqual(['💬 **You, from Pixel**\n> What is new?\n> Today\n📎 photo.png']);
        // Discord shows that TARS is working before there is anything to print.
        expect(thread.typed).toBeGreaterThan(0);
        turn.step(step('c1', { state: 'running', detail: 'news' }));
        await flush();
        expect(shown()[1]).toContain('⚙️ **Web search** · news');
        turn.step(step('c1', { detail: 'news', elapsedMs: 1_200 }));
        turn.finish('done', 'Two things.');
        await flush();
        expect(shown()).toHaveLength(3);
        expect(shown()[1]).toMatch(/^\*\*1 tool\*\* · .*\n✅ \*\*Web search\*\* · news · 1\.2 s$/);
        expect(shown()[2]).toBe('Two things.');
        const { typed } = thread;
        await flush(60_000);
        expect(thread.typed).toBe(typed);
    });

    it('keeps one activity message with every tool for a long turn, and never posts it again', async () => {
        const turn = log.open({ id: 'a', origin: 'discord', text: 'Work' });
        turn.start();
        for (let i = 0; i < 120; i++) {
            const id = `c${i}`;
            const tool = { name: `tool_${i}`, label: `Tool ${i}` };
            turn.step(step(id, { ...tool, state: 'running' }));
            await flush(500);
            turn.step(step(id, tool));
        }
        turn.finish('done', 'Done.');
        await flush();
        const text = shown().join('\n');
        for (let i = 0; i < 120; i++) expect(text).toContain(`**Tool ${i}**`);
        // The Discord reply itself comes from the channel that received the message.
        expect(shown().every((content) => content.includes('**Tool'))).toBe(true);
        expect(thread.messages.length).toBeLessThanOrEqual(3);
        // One minute of work: at most one edit every two seconds per page.
        expect(thread.edits).toBeLessThan(80);
    });

    it('shows no activity when the owner turned status updates off, but still the exchange', async () => {
        activity.mockReturnValue(false);
        const turn = log.open({ id: 'a', origin: 'voice', text: 'Any news?' });
        turn.step(step('c1'));
        turn.finish('done', 'None.');
        await flush();
        expect(shown()).toEqual(['💬 **You, by voice**\n> Any news?', 'None.']);
    });

    it('offers Undo under the reply and follows what became of the memory', async () => {
        const id = 'mem_3f0c9f43-9a55-4c1e-8c1f-0123456789ab';
        const turn = log.open({ id: 'a', origin: 'app', from: 'Pixel', text: 'I moved to Rome' });
        turn.start();
        turn.finish('done', 'Nice.');
        await flush(3_000);
        log.addSaved('a', { id, revision: 2, text: 'Lives in *Rome*', state: 'saved' });
        await flush();
        expect(shown().slice(1)).toEqual(['Nice.', '💾 **Saved:** Lives in Rome']);
        expect(thread.messages[2].buttons).toEqual([`undo:${id.slice(4)}:2`]);
        // Undone in the app, an hour later.
        await flush(60 * 60_000);
        log.updateSaved(id, (revision) => ({ id, revision, text: '', state: 'undone' }));
        await flush();
        expect(shown()[2]).toBe('↩️ **Undone.** Not kept in memory.');
        expect(thread.messages[2].buttons).toEqual([]);
        expect(thread.messages).toHaveLength(3);
    });

    it('puts a Saved note under the reply that the Discord channel sends itself', async () => {
        const turn = log.open({ id: 'd', origin: 'discord', text: 'Remember that I like tea' });
        turn.start();
        turn.saved({ id: 'mem_1', revision: 1, text: 'Owner likes tea', state: 'saved' });
        turn.finish('done', 'Kept.');
        await flush(1_000);
        expect(shown()).toEqual([]);
        await flush(1_000);
        expect(shown()).toEqual(['💾 **Saved:** Owner likes tea']);
    });

    it('does not post an alert again: the scheduler already sent it here', async () => {
        for (const origin of ['pulse', 'schedule'] as const)
            log.open({ id: origin, origin, text: '' }).finish('done', '**The bill**');
        await flush();
        expect(shown()).toEqual([]);
    });

    it('keeps the saved address out of Discord', async () => {
        log.open({ id: 'a', origin: 'voice', text: 'Where do I live?' }).finish(
            'done',
            'You live at 123 Example Way.'
        );
        await flush();
        expect(shown()[1]).toBe('🔒 Open the app to see this reply.');
    });

    it('reports stopped and failed turns', async () => {
        log.open({ id: 'a', origin: 'app', text: 'One' }).finish('cancelled', '');
        log.open({ id: 'b', origin: 'app', text: 'Two' }).finish('failed', 'It broke.');
        await flush();
        expect(shown().filter((content) => !content.startsWith('💬'))).toEqual([
            '⏹️ Stopped.',
            '❌ It broke.'
        ]);
    });

    it('asks for confirmation with buttons and closes the question on every answer', async () => {
        const turn = log.open({ id: 'a', origin: 'voice', text: 'Add a task' });
        const view: ApprovalView = {
            id: '3f0c9f43-9a55-4c1e-8c1f-0123456789ab',
            label: 'Tasks',
            detail: 'manage_tasks\n{"title":"``` fence"}',
            expiresAt: new Date(Date.now() + 1_000).toISOString(),
            state: 'pending'
        };
        turn.approval(view);
        turn.finish('done', 'It is waiting for your OK.');
        await flush();
        const card = thread.messages.find(({ content }) => content.startsWith('🔐'))!;
        expect(card.buttons).toEqual([
            `approval:${view.id}:approve`,
            `approval:${view.id}:decline`
        ]);
        expect(card.content.match(/```/g)).toHaveLength(2);
        // Answered in the app after the turn ended.
        log.setApproval('a', { ...view, state: 'declined' });
        await flush();
        expect(card.content).toContain('Declined');
        expect(card.buttons).toEqual([]);
    });

    it('resumes after an outage without repeating what was already sent', async () => {
        const turn = log.open({ id: 'a', origin: 'app', text: 'Hello' });
        await flush();
        expect(shown()).toHaveLength(1);
        thread.failures = 3;
        turn.finish('done', 'Hi.');
        await flush();
        expect(shown()).toHaveLength(1);
        await flush(30_000);
        expect(shown()).toEqual(['💬 **You, from the app**\n> Hello', 'Hi.']);
        expect(warn).toHaveBeenCalledOnce();
    });

    it('marks activity that a restart cut off', async () => {
        const turn = log.open({ id: 'a', origin: 'app', text: 'Work' });
        turn.step(step('c1', { state: 'running' }));
        await flush();
        mirror.stop();
        log = new TurnLog();
        mirror = create();
        mirror.start();
        await flush();
        expect(shown()[1]).toContain('Interrupted by a restart');
        mirror.stop();
        const { edits } = thread;
        mirror = create();
        mirror.start();
        await flush();
        expect(thread.edits).toBe(edits);
    });

    it('waits for Discord to connect before it closes activity from before a restart', async () => {
        log.open({ id: 'a', origin: 'app', text: 'Work' }).step(step('c1', { state: 'running' }));
        await flush();
        mirror.stop();
        log = new TurnLog();
        mirror = create();
        const edit = vi.spyOn(thread, 'edit');
        edit.mockRejectedValue(new Error('Discord is not connected.'));
        mirror.start();
        // A new turn must not make the mirror forget the old message.
        log.open({ id: 'b', origin: 'discord', text: 'Next' }).step(
            step('c2', { state: 'running' })
        );
        await flush(1_500);
        expect(shown()[1]).not.toContain('Interrupted');
        edit.mockRestore();
        await flush(10_000);
        expect(shown()[1]).toContain('Interrupted by a restart');
    });

    it('sends a long change to the app instead of offering to approve part of it', async () => {
        const turn = log.open({ id: 'a', origin: 'voice', text: 'Send the report' });
        turn.start();
        log.setApproval('a', {
            id: '11111111-1111-4111-8111-111111111111',
            label: 'Send',
            detail: 'x'.repeat(1_501),
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            state: 'pending'
        });
        await flush();
        const card = thread.messages.at(-1)!;
        expect(card.content).toContain('Open the app to read and approve it');
        expect(card.buttons).toEqual(['approval:11111111-1111-4111-8111-111111111111:decline']);
    });
});

describe('activity text', () => {
    const timed = (id: string, over: Partial<ToolStep> = {}): ToolStep => ({
        ...step(id, over),
        elapsedMs: 1_000
    });
    it('joins repeats of one finished tool and keeps failures apart', () => {
        expect(
            activityLines([
                timed('1', { detail: 'a' }),
                timed('2', { detail: 'b' }),
                timed('3', { state: 'failed' }),
                timed('4', { label: 'Shell`*', name: 'bash', summary: 'Waiting for your OK' })
            ])
        ).toEqual([
            '✅ **Web search** ×2 · b · 2.0 s',
            '⚠️ **Web search** · 1.0 s',
            '✅ **Shell** · Waiting for your OK · 1.0 s'
        ]);
    });
    it('keeps every page inside one Discord message', () => {
        const pages = activityPages(
            {
                seq: 1,
                id: 'a',
                origin: 'app',
                at: new Date(0).toISOString(),
                text: '',
                state: 'running',
                activity: 'Thinking…',
                steps: Array.from({ length: 200 }, (_, i) =>
                    timed(`${i}`, { name: `n${i}`, detail: 'x'.repeat(120) })
                )
            },
            5_000
        );
        expect(pages).toHaveLength(5);
        for (const page of pages) expect(page.length).toBeLessThan(2_000);
        expect(pages.at(-1)).toMatch(/^⏳ \*\*Thinking…\*\* · 200 tools/);
        const hidden = Number(/… (\d+) more in the app$/.exec(pages[3])?.[1]);
        const lines = pages.join('\n').match(/✅/g)!;
        expect(lines.length + hidden).toBe(200);
    });
});

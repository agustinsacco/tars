import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Origin } from '../../harness/policy.js';
import {
    isFinished,
    type ApprovalView,
    type ToolStep,
    type TurnLog,
    type TurnSnapshot
} from '../../harness/turn-log.js';
import type { SavedNote } from '../../memory/ledger.js';
import { DLPService } from '../../utils/dlp-service.js';
import { writePrivateFileAtomic } from '../../utils/private-file.js';

export interface MirrorButton {
    readonly id: string;
    readonly label: string;
    readonly style: 'approve' | 'decline' | 'undo';
}

/** The owner's direct message. The mirror decides what to say; the channel knows how. */
export interface OwnerThread {
    /**
     * Sends formatted text, split if needed, and returns the first message ID. With `buttons`, even
     * an empty list, the text is sent exactly as written.
     */
    post(content: string, buttons?: readonly MirrorButton[]): Promise<string>;
    /** Resolves false when the message is gone. */
    edit(messageId: string, content: string, buttons?: readonly MirrorButton[]): Promise<boolean>;
    typing(): Promise<void>;
}

export interface MirrorOptions {
    /** Show tool activity. Follows the owner's status setting for the current model. */
    readonly activity: () => boolean;
    /** Text that must not leave this host, such as a reply with the saved address. */
    readonly withhold?: (reply: string) => boolean;
    readonly stateFile: string;
    readonly warn: (message: string) => void;
    readonly now?: () => number;
}

interface Mirrored {
    snapshot: TurnSnapshot;
    quoted: boolean;
    replied: boolean;
    pages: { id: string; text: string }[];
    approvals: Map<string, { id: string; state: ApprovalView['state'] }>;
    saved: Map<string, { id: string; state: SavedNote['state'] }>;
    editedAt: number;
    failures: number;
    retrying?: boolean;
    timer?: NodeJS.Timeout;
}

const PAGE_CHARS = 1_800;
const MAX_PAGES = 5;
const APPROVAL_CHARS = 1_500;
const TYPING_MS = 8_000;
const MAX_FAILURES = 20;
/** Finished turns that can still get a Saved note, or an Undo from the app. */
const KEEP_SAVED = 40;
/** The channel sends its own reply when the turn ends. A Saved note goes under it. */
const REPLY_FIRST_MS = 1_500;
const WITHHELD = '🔒 Open the app to see this reply.';
const MIRRORED: ReadonlySet<Origin> = new Set(['app', 'voice']);
const State = z.record(z.string(), z.array(z.string()));

const seconds = (ms: number): string =>
    ms < 60_000 ? `${(ms / 1_000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;
const plain = (text: string): string => text.replace(/[`*_~|<>[\]\\]/gu, '').trim();
const quote = (text: string): string =>
    text
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');

const ICON: Record<ToolStep['state'], string> = {
    running: '⚙️',
    done: '✅',
    failed: '⚠️',
    cancelled: '⏹️'
};

/** One line for each run of the same tool, so a long turn stays readable and nothing is lost. */
export function activityLines(steps: readonly ToolStep[]): string[] {
    const groups: ToolStep[][] = [];
    for (const step of steps) {
        const last = groups.at(-1);
        if (last?.[0].name === step.name && last[0].state === step.state && step.state === 'done')
            last.push(step);
        else groups.push([step]);
    }
    return groups.map((group) => {
        const step = group.at(-1)!;
        const total = group.reduce((sum, { elapsedMs }) => sum + elapsedMs, 0);
        const about = step.summary ?? step.detail ?? step.preview;
        return [
            `${ICON[step.state]} **${plain(step.label)}**${group.length > 1 ? ` ×${group.length}` : ''}`,
            about && plain(about).slice(0, 100),
            step.state === 'running' ? undefined : seconds(total)
        ]
            .filter(Boolean)
            .join(' · ');
    });
}

export function activityPages(turn: TurnSnapshot, now: number): string[] {
    const count = turn.steps.length;
    const tools = `${count} ${count === 1 ? 'tool' : 'tools'}`;
    const elapsed = seconds(
        (turn.finishedAt ? Date.parse(turn.finishedAt) : now) - Date.parse(turn.at)
    );
    const header = !isFinished(turn.state)
        ? `⏳ **${plain(turn.activity ?? 'Working…')}** · ${tools}`
        : turn.state === 'done'
          ? `**${tools}** · ${elapsed}`
          : `**${turn.state === 'cancelled' ? 'Stopped' : 'Failed'}** · ${tools} · ${elapsed}`;
    const pages: string[] = [];
    let page = '';
    for (const line of activityLines(turn.steps)) {
        if (page && page.length + line.length + 1 > PAGE_CHARS) {
            pages.push(page);
            page = '';
        }
        page += (page ? '\n' : '') + line;
    }
    pages.push(page);
    // The newest page carries the header: it is the one at the bottom of the conversation.
    const kept = pages.slice(0, MAX_PAGES);
    if (pages.length > MAX_PAGES) {
        const hidden = pages
            .slice(MAX_PAGES - 1, -1)
            .join('\n')
            .split('\n').length;
        kept[MAX_PAGES - 2] += `\n… ${hidden} more in the app`;
        kept[MAX_PAGES - 1] = pages.at(-1)!;
    }
    return kept.map((text, index) => (index === kept.length - 1 ? `${header}\n${text}` : text));
}

/**
 * Keeps the owner's Discord conversation in step with every other surface. App and voice turns
 * appear as quotes with their reply. Every turn that uses tools gets one activity message, which
 * is edited while it runs and stays afterwards. Private turns never reach the log, so they can't
 * reach Discord.
 */
export class DiscordTurnMirror {
    private readonly turns = new Map<string, Mirrored>();
    private readonly settledTurns = new Map<string, Mirrored>();
    private queue: Promise<void> = Promise.resolve();
    private unsubscribe?: () => void;
    private typingTimer?: NodeJS.Timeout;
    /** Activity messages that a restart left open, by turn. */
    private interrupted = new Map<string, string[]>();
    private recoveryTimer?: NodeJS.Timeout;
    private readonly now: () => number;

    public constructor(
        private readonly log: TurnLog,
        private readonly thread: OwnerThread,
        private readonly options: MirrorOptions
    ) {
        this.now = options.now ?? Date.now;
    }

    public start(): void {
        this.loadInterrupted();
        this.closeInterrupted();
        this.unsubscribe = this.log.subscribe((turn) => this.receive(turn));
    }

    public stop(): void {
        this.unsubscribe?.();
        clearInterval(this.typingTimer);
        clearTimeout(this.recoveryTimer);
        this.typingTimer = undefined;
        for (const { timer } of this.turns.values()) clearTimeout(timer);
    }

    /** Resolves when everything seen so far was sent or given up on. */
    public settled(): Promise<void> {
        return this.queue;
    }

    private receive(turn: TurnSnapshot): void {
        const known = this.turns.get(turn.id) ?? this.settledTurns.get(turn.id);
        // Every turn is seen when it opens. A finished one without a record was given up on.
        if (!known && isFinished(turn.state)) return;
        const entry: Mirrored = known ?? {
            snapshot: turn,
            quoted: !MIRRORED.has(turn.origin),
            replied: !MIRRORED.has(turn.origin),
            pages: [],
            approvals: new Map(),
            saved: new Map(),
            editedAt: 0,
            failures: 0
        };
        entry.snapshot = turn;
        this.turns.set(turn.id, entry);
        this.settledTurns.delete(turn.id);
        this.updateTyping();
        if (entry.retrying) return; // The retry sends the latest state.
        // A finished turn, a new page or a confirmation goes out now. Other edits are combined.
        const urgent =
            isFinished(turn.state) ||
            !entry.quoted ||
            (!entry.pages.length && turn.steps.length > 0) ||
            (turn.approvals ?? []).some(
                ({ id, state }) => entry.approvals.get(id)?.state !== state
            );
        const underReply =
            isFinished(turn.state) && turn.origin === 'discord' && turn.saved && !entry.saved.size;
        if (urgent) this.schedule(entry, underReply ? REPLY_FIRST_MS : 0);
        else if (turn.steps.length) this.schedule(entry, this.editDelay(entry));
    }

    /** Slower edits for longer turns keep well inside Discord's limits. */
    private editDelay(entry: Mirrored): number {
        const age = this.now() - Date.parse(entry.snapshot.at);
        const spacing = age < 60_000 ? 2_000 : age < 300_000 ? 5_000 : 10_000;
        return Math.max(0, entry.editedAt + spacing - this.now());
    }

    private schedule(entry: Mirrored, delay: number): void {
        if (delay > 0) {
            if (entry.timer) return;
            entry.timer = setTimeout(() => {
                entry.timer = undefined;
                this.schedule(entry, 0);
            }, delay);
            entry.timer.unref?.();
            return;
        }
        clearTimeout(entry.timer);
        entry.timer = undefined;
        this.queue = this.queue.then(() => this.sync(entry));
    }

    /** Brings Discord to the latest snapshot. Each finished step is kept, so a retry resumes. */
    private async sync(entry: Mirrored): Promise<void> {
        const turn = entry.snapshot;
        try {
            if (!entry.quoted) {
                const from =
                    turn.origin === 'voice' ? 'by voice' : `from ${turn.from ?? 'the app'}`;
                const files = turn.files?.map(({ name }) => `📎 ${plain(name)}`).join('\n');
                const text = turn.text.length > 1_500 ? `${turn.text.slice(0, 1_500)}…` : turn.text;
                await this.thread.post(
                    `💬 **You, ${plain(from)}**\n${quote(text)}${files ? `\n${files}` : ''}`
                );
                entry.quoted = true;
            }
            if (turn.steps.length && this.options.activity()) await this.syncActivity(entry, turn);
            for (const approval of turn.approvals ?? []) await this.syncApproval(entry, approval);
            if (isFinished(turn.state) && !entry.replied) {
                await this.thread.post(this.replyText(turn));
                entry.replied = true;
            }
            // Under the reply, so it does not break up the answer.
            if (isFinished(turn.state))
                for (const note of turn.saved ?? []) await this.syncSaved(entry, note);
            entry.failures = 0;
            const waiting = (turn.approvals ?? []).some(({ state }) => state === 'pending');
            if (isFinished(turn.state) && !waiting && entry.snapshot === turn) {
                this.turns.delete(turn.id);
                this.settledTurns.set(turn.id, entry);
                if (this.settledTurns.size > KEEP_SAVED)
                    this.settledTurns.delete(this.settledTurns.keys().next().value!);
                this.saveState();
            }
        } catch (error) {
            entry.failures++;
            const reason = DLPService.scrub(error instanceof Error ? error.message : String(error));
            if (entry.failures > MAX_FAILURES) {
                this.options.warn(`Discord mirror gave up on one turn: ${reason}`);
                this.turns.delete(turn.id);
                return;
            }
            if (entry.failures === 1) this.options.warn(`Discord mirror will retry: ${reason}`);
            entry.retrying = true;
            clearTimeout(entry.timer);
            entry.timer = setTimeout(
                () => {
                    entry.retrying = false;
                    this.schedule(entry, 0);
                },
                Math.min(60_000, 1_000 * 2 ** entry.failures)
            );
            entry.timer.unref?.();
        }
    }

    private replyText(turn: TurnSnapshot): string {
        if (turn.state === 'cancelled') return '⏹️ Stopped.';
        const reply = turn.reply?.trim() || '(No text in this reply.)';
        if (turn.state === 'failed') return `❌ ${reply}`;
        return this.options.withhold?.(reply) ? WITHHELD : reply;
    }

    private async syncActivity(entry: Mirrored, turn: TurnSnapshot): Promise<void> {
        const pages = activityPages(turn, this.now());
        for (const [index, text] of pages.entries()) {
            const sent = entry.pages[index];
            if (sent?.text === text) continue;
            // A message the owner deleted stays deleted. Do not post it again.
            if (sent) await this.thread.edit(sent.id, text);
            const id = sent?.id ?? (await this.thread.post(text));
            entry.pages[index] = { id, text };
            if (!sent) this.saveState();
        }
        entry.editedAt = this.now();
    }

    private async syncApproval(entry: Mirrored, approval: ApprovalView): Promise<void> {
        const sent = entry.approvals.get(approval.id);
        if (sent?.state === approval.state) return;
        // Never offer Approve for a change that is not fully visible here.
        const long = approval.detail.length > APPROVAL_CHARS;
        const text = approval.detail.replaceAll('```', "'''").slice(0, APPROVAL_CHARS);
        const detail = `**${plain(approval.label)}**\n\`\`\`\n${text}${long ? '\n…' : ''}\n\`\`\``;
        if (approval.state === 'pending') {
            const id = await this.thread.post(
                `🔐 **Approve this?** Expires in 10 minutes.${long ? ' It is too long for Discord. Open the app to read and approve it.' : ''}\n${detail}`,
                [
                    ...(long
                        ? []
                        : [
                              {
                                  id: `approval:${approval.id}:approve`,
                                  label: 'Approve',
                                  style: 'approve' as const
                              }
                          ]),
                    { id: `approval:${approval.id}:decline`, label: 'Decline', style: 'decline' }
                ]
            );
            entry.approvals.set(approval.id, { id, state: approval.state });
            return;
        }
        const outcome = {
            approved: '✅ **Approved**',
            declined: '🚫 **Declined.** Nothing changed.',
            expired: '⌛ **Expired.** Nothing changed.',
            failed: '⚠️ **Approved, but it did not work**'
        }[approval.state];
        if (sent) await this.thread.edit(sent.id, `${outcome}\n${detail}`, []);
        entry.approvals.set(approval.id, { id: sent?.id ?? '', state: approval.state });
    }

    private async syncSaved(entry: Mirrored, note: SavedNote): Promise<void> {
        const key = `${note.id}:${note.revision}`;
        const sent = entry.saved.get(key);
        if (sent?.state === note.state) return;
        if (!sent && note.state !== 'saved') return;
        const text = {
            saved: `💾 **Saved:** ${plain(note.text)}${note.was ? `\n-# Before: ${plain(note.was)}` : ''}`,
            undone: '↩️ **Undone.** Not kept in memory.',
            changed: `💾 **Saved, then edited:** ${plain(note.text)}`
        }[note.state];
        const buttons: MirrorButton[] =
            note.state === 'saved'
                ? [{ id: `undo:${key.replace(/^mem_/u, '')}`, label: 'Undo', style: 'undo' }]
                : [];
        if (sent) await this.thread.edit(sent.id, text, buttons);
        const id = sent?.id ?? (await this.thread.post(text, buttons));
        entry.saved.set(key, { id, state: note.state });
    }

    private updateTyping(): void {
        const running = this.log
            .running()
            .some(({ origin }) => origin !== 'relay' && origin !== 'discord');
        if (!running) {
            clearInterval(this.typingTimer);
            this.typingTimer = undefined;
        } else if (!this.typingTimer) {
            const type = () => void this.thread.typing().catch(() => undefined);
            type();
            this.typingTimer = setInterval(type, TYPING_MS);
            this.typingTimer.unref?.();
        }
    }

    /** Remembers open activity messages only, so a restart can close them instead of leaving ⏳. */
    private saveState(): void {
        const open: Record<string, string[]> = Object.fromEntries(this.interrupted);
        for (const [id, { pages, snapshot }] of this.turns)
            if (pages.length && !isFinished(snapshot.state))
                open[id] = pages.map((page) => page.id);
        try {
            fs.mkdirSync(path.dirname(this.options.stateFile), { recursive: true });
            writePrivateFileAtomic(this.options.stateFile, `${JSON.stringify(open)}\n`);
        } catch {
            this.options.warn('Discord mirror state could not be saved.');
        }
    }

    private loadInterrupted(): void {
        try {
            const open = State.parse(JSON.parse(fs.readFileSync(this.options.stateFile, 'utf8')));
            this.interrupted = new Map(Object.entries(open));
        } catch {
            // Nothing was open, or the file is unreadable. Neither needs a message.
        }
    }

    /** Discord connects after the mirror starts, so this waits until an edit goes through. */
    private closeInterrupted(attempt = 0): void {
        if (!this.interrupted.size) return;
        this.queue = this.queue.then(async () => {
            try {
                for (const [turnId, pages] of this.interrupted) {
                    const last = pages.at(-1);
                    if (last)
                        await this.thread.edit(
                            last,
                            '⚠️ **Interrupted by a restart.** It was not retried.'
                        );
                    this.interrupted.delete(turnId);
                }
            } catch {
                if (attempt < MAX_FAILURES) {
                    this.recoveryTimer = setTimeout(
                        () => this.closeInterrupted(attempt + 1),
                        Math.min(60_000, 1_000 * 2 ** attempt)
                    );
                    this.recoveryTimer.unref?.();
                    return;
                }
                this.interrupted.clear();
                this.options.warn('Discord activity from before the restart could not be closed.');
            }
            this.saveState();
        });
    }
}

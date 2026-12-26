import { randomUUID } from 'node:crypto';
import type { SavedNote } from '../memory/ledger.js';
import type { Origin } from './policy.js';

export type TurnState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export const isFinished = (state: TurnState): boolean => state !== 'queued' && state !== 'running';

/** One tool call as the owner sees it. Never raw arguments, reasoning or a personal result. */
export interface ToolStep {
    /** Provider call ID, unique within the turn. */
    readonly id: string;
    name: string;
    label: string;
    detail?: string;
    state: 'running' | 'done' | 'failed' | 'cancelled';
    elapsedMs: number;
    preview?: string;
    summary?: string;
}

export interface ApprovalView {
    readonly id: string;
    readonly label: string;
    /** The exact call, redacted and bounded. */
    readonly detail: string;
    readonly expiresAt: string;
    state: 'pending' | 'approved' | 'declined' | 'expired' | 'failed';
}

/** Everything a surface needs to draw one turn. A later snapshot replaces an earlier one. */
export interface TurnSnapshot {
    /** Changes with every update. Ask for everything after the last one you saw. */
    readonly seq: number;
    readonly id: string;
    readonly origin: Origin;
    /** Human name of the sending device or host. */
    readonly from?: string;
    readonly at: string;
    readonly text: string;
    readonly files?: readonly { name: string; mime: string }[];
    readonly state: TurnState;
    readonly thinking?: boolean;
    readonly activity?: string;
    readonly partial?: string;
    readonly steps: readonly ToolStep[];
    readonly approvals?: readonly ApprovalView[];
    /** Memories this turn saved without asking, so the owner can undo them. */
    readonly saved?: readonly SavedNote[];
    readonly reply?: string;
    readonly finishedAt?: string;
}

export interface OpenTurn {
    readonly id: string;
    readonly origin: Origin;
    readonly from?: string;
    readonly text: string;
    readonly files?: readonly { name: string; mime: string }[];
    readonly at?: number;
    /** The gateway already stores its own turns. Every other origin is stored from this log. */
    readonly stored?: boolean;
    readonly cancel?: () => void;
}

export interface TurnUpdate {
    delta?: string;
    activity?: string;
    reset?: boolean;
    thinking?: boolean;
}

/** Writer for one turn. Calls after `finish` are ignored. */
export interface TurnHandle {
    readonly id: string;
    start(): void;
    update(event: TurnUpdate): void;
    step(step: Omit<ToolStep, 'elapsedMs'> & { elapsedMs?: number }): void;
    approval(view: ApprovalView): void;
    saved(note: SavedNote): void;
    finish(state: Exclude<TurnState, 'queued' | 'running'>, reply: string): void;
}

export type TurnChange = 'opened' | 'updated' | 'finished';
export type TurnListener = (turn: TurnSnapshot, change: TurnChange, stored: boolean) => void;

interface Entry {
    seq: number;
    readonly input: OpenTurn;
    readonly at: number;
    state: TurnState;
    thinking: boolean;
    activity?: string;
    partial: string;
    readonly steps: (ToolStep & { startedAt: number })[];
    readonly approvals: ApprovalView[];
    readonly saved: SavedNote[];
    reply?: string;
    finishedAt?: number;
}

export interface TurnChanges {
    /** Changes when the host restarts, so a client knows its number is from an earlier log. */
    epoch: string;
    seq: number;
    /** The caller is too far behind. Read stored history again. */
    reset: boolean;
    turns: TurnSnapshot[];
}

const KEEP_FINISHED = 40;
const KEEP_FINISHED_MS = 30 * 60_000;
const MAX_PARTIAL_CHARS = 256 * 1024;
export const MAX_STEPS = 200;
const COALESCE_MS = 120;

/**
 * The live view of every shared turn, whichever surface started it. Private turns are never
 * written here. History is the gateway's job; this only carries what is happening now.
 */
export class TurnLog {
    public readonly epoch = randomUUID();
    private seq = 0;
    private prunedSeq = 0;
    private readonly entries = new Map<string, Entry>();
    private readonly listeners = new Set<TurnListener>();

    public constructor(
        private readonly now: () => number = Date.now,
        private readonly onListenerError: (error: unknown) => void = () => undefined
    ) {}

    public subscribe(listener: TurnListener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    public has(id: string): boolean {
        return this.entries.has(id);
    }

    public get(id: string): TurnSnapshot | undefined {
        const entry = this.entries.get(id);
        return entry && this.snapshot(entry);
    }

    public running(): TurnSnapshot[] {
        return [...this.entries.values()]
            .filter((entry) => entry.state === 'running')
            .map((entry) => this.snapshot(entry));
    }

    /** Asks the turn to stop. False when it already finished or can't be cancelled. */
    public cancel(id: string): boolean {
        const entry = this.entries.get(id);
        if (!entry || isFinished(entry.state) || !entry.input.cancel) return false;
        entry.input.cancel();
        return true;
    }

    /** Asks turns of one origin that opened before `id` to stop. Returns whether there was one. */
    public cancelEarlier(origin: Origin, id: string): boolean {
        const ids = [...this.entries.keys()];
        const earlier = ids
            .slice(0, Math.max(0, ids.indexOf(id)))
            .filter((other) => this.entries.get(other)?.input.origin === origin);
        return earlier.filter((other) => this.cancel(other)).length > 0;
    }

    public open(input: OpenTurn): TurnHandle {
        if (this.entries.has(input.id)) throw new Error('Turn is already open');
        const entry: Entry = {
            seq: 0,
            input,
            at: input.at ?? this.now(),
            state: 'queued',
            thinking: false,
            partial: '',
            steps: [],
            approvals: [],
            saved: []
        };
        this.entries.set(input.id, entry);
        this.changed(entry, 'opened');
        const whileOpen = (work: () => void) => {
            if (isFinished(entry.state)) return;
            work();
            this.changed(entry, isFinished(entry.state) ? 'finished' : 'updated');
        };
        return {
            id: input.id,
            start: () =>
                whileOpen(() => {
                    entry.state = 'running';
                }),
            update: ({ delta, activity, reset, thinking }) =>
                whileOpen(() => {
                    if (reset) entry.partial = '';
                    if (thinking !== undefined) entry.thinking = thinking;
                    if (delta) {
                        entry.thinking = false;
                        entry.partial = (entry.partial + delta).slice(0, MAX_PARTIAL_CHARS);
                    }
                    if (activity !== undefined) entry.activity = activity;
                }),
            step: (step) =>
                whileOpen(() => {
                    entry.thinking = false;
                    const known = entry.steps.find(({ id }) => id === step.id);
                    if (known) {
                        Object.assign(known, step, {
                            elapsedMs: step.elapsedMs ?? this.now() - known.startedAt
                        });
                    } else if (entry.steps.length < MAX_STEPS) {
                        entry.steps.push({ elapsedMs: 0, ...step, startedAt: this.now() });
                    }
                }),
            approval: (view) => this.setApproval(input.id, view),
            saved: (note) => this.addSaved(input.id, note),
            finish: (state, reply) =>
                whileOpen(() => {
                    for (const step of entry.steps) {
                        if (step.state !== 'running') continue;
                        step.state = 'cancelled';
                        step.elapsedMs = this.now() - step.startedAt;
                    }
                    entry.state = state;
                    entry.reply = reply;
                    entry.partial = '';
                    entry.thinking = false;
                    entry.activity = undefined;
                    entry.finishedAt = this.now();
                })
        };
    }

    /** An approval outlives its turn, so it can change after the turn finished. */
    public setApproval(turnId: string, view: ApprovalView): void {
        const entry = this.entries.get(turnId);
        if (!entry) return;
        const index = entry.approvals.findIndex(({ id }) => id === view.id);
        if (index < 0) entry.approvals.push({ ...view });
        else entry.approvals[index] = { ...view };
        this.changed(entry, 'updated');
    }

    /** Most facts are found in a message after its reply went out. */
    public addSaved(turnId: string, note: SavedNote): void {
        const entry = this.entries.get(turnId);
        if (!entry) return;
        entry.saved.push(note);
        this.changed(entry, 'updated');
    }

    /** A saved memory can be undone or edited anywhere, long after its turn finished. */
    public updateSaved(id: string, read: (revision: number) => SavedNote): void {
        for (const entry of this.entries.values()) {
            let changed = false;
            for (const [index, note] of entry.saved.entries()) {
                if (note.id !== id) continue;
                const next = read(note.revision);
                if (next.state === note.state) continue;
                entry.saved[index] = next;
                changed = true;
            }
            if (changed) this.changed(entry, 'updated');
        }
    }

    public changes(after: number, epoch?: string): TurnChanges {
        const known = epoch === this.epoch && after <= this.seq;
        const from = known ? after : 0;
        return {
            epoch: this.epoch,
            seq: this.seq,
            reset: !known || from < this.prunedSeq,
            turns: [...this.entries.values()]
                .filter((entry) => entry.seq > from)
                .map((entry) => this.snapshot(entry))
        };
    }

    /** Resolves when something changed after `after`, when `ms` passed or when `signal` aborts. */
    public async wait(after: number, ms: number, signal: AbortSignal): Promise<void> {
        if (after > this.seq || signal.aborted) return;
        if (this.seq === after) {
            await new Promise<void>((resolve) => {
                const done = () => {
                    clearTimeout(timer);
                    unsubscribe();
                    signal.removeEventListener('abort', done);
                    resolve();
                };
                const timer = setTimeout(done, ms);
                const unsubscribe = this.subscribe(done);
                signal.addEventListener('abort', done, { once: true });
            });
        }
        if (this.seq === after || signal.aborted) return;
        // Text arrives a token at a time. Collect a few before answering.
        await new Promise((resolve) => setTimeout(resolve, COALESCE_MS));
    }

    private snapshot(entry: Entry): TurnSnapshot {
        const { input } = entry;
        return {
            seq: entry.seq,
            id: input.id,
            origin: input.origin,
            ...(input.from && { from: input.from }),
            at: new Date(entry.at).toISOString(),
            text: input.text,
            ...(input.files?.length && { files: input.files }),
            state: entry.state,
            ...(entry.thinking && { thinking: true }),
            ...(entry.activity && { activity: entry.activity }),
            ...(entry.partial && { partial: entry.partial }),
            steps: entry.steps.map(({ startedAt, ...step }) => ({
                ...step,
                elapsedMs: step.state === 'running' ? this.now() - startedAt : step.elapsedMs
            })),
            ...(entry.approvals.length && { approvals: entry.approvals.map((a) => ({ ...a })) }),
            ...(entry.saved.length && { saved: entry.saved.map((note) => ({ ...note })) }),
            ...(entry.reply !== undefined && { reply: entry.reply }),
            ...(entry.finishedAt && { finishedAt: new Date(entry.finishedAt).toISOString() })
        };
    }

    private changed(entry: Entry, change: TurnChange): void {
        entry.seq = ++this.seq;
        if (change === 'finished') this.prune();
        const snapshot = this.snapshot(entry);
        for (const listener of [...this.listeners]) {
            try {
                listener(snapshot, change, entry.input.stored === true);
            } catch (error) {
                this.onListenerError(error);
            }
        }
    }

    private prune(): void {
        const finished = [...this.entries.values()].filter(
            (entry) =>
                isFinished(entry.state) &&
                !entry.approvals.some((approval) => approval.state === 'pending')
        );
        const cutoff = this.now() - KEEP_FINISHED_MS;
        finished
            .filter(
                (entry, index) =>
                    index < finished.length - KEEP_FINISHED || (entry.finishedAt ?? 0) < cutoff
            )
            .forEach((entry) => {
                this.prunedSeq = Math.max(this.prunedSeq, entry.seq);
                this.entries.delete(entry.input.id);
            });
    }
}

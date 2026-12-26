import type { Message, SavedNote, ToolCard, Turn } from './api';

/** An exact change that waits for the owner. The first answer from any surface wins. */
export interface Approval {
    id: string;
    label: string;
    detail: string;
    expiresAt: string;
    state: 'pending' | 'approved' | 'declined' | 'expired' | 'failed';
}

/** One shared turn as the host sees it now, whichever surface sent it. */
export interface LiveTurn {
    seq: number;
    id: string;
    origin: string;
    from?: string;
    at: string;
    text: string;
    files?: Message['files'];
    state: Turn['state'];
    thinking?: boolean;
    activity?: string;
    partial?: string;
    steps: (ToolCard & { id: string })[];
    approvals?: Approval[];
    saved?: SavedNote[];
    reply?: string;
    finishedAt?: string;
}

export interface TurnChanges {
    epoch: string;
    seq: number;
    /** Everything the host still has. What this device held before is out of date. */
    reset: boolean;
    turns: LiveTurn[];
}

export interface Cursor {
    epoch?: string;
    after: number;
}

const KEEP_FINISHED = 60;
const MAX_RETRY_MS = 15_000;
/** A host holds a request until something changes. Anything faster must not become a busy loop. */
const EMPTY_REPLY_MS = 250;

export const isOpen = ({ state }: Pick<LiveTurn, 'state'>) =>
    state === 'queued' || state === 'running';

function isChanges(value: unknown): value is TurnChanges {
    const changes = value as Partial<TurnChanges> | null;
    return (
        typeof changes?.epoch === 'string' &&
        Number.isSafeInteger(changes.seq) &&
        Array.isArray(changes.turns)
    );
}

export function applyChanges(current: LiveTurn[], changes: TurnChanges): LiveTurn[] {
    const turns = new Map((changes.reset ? [] : current).map((turn) => [turn.id, turn]));
    for (const turn of changes.turns) turns.set(turn.id, turn);
    const all = [...turns.values()];
    let extra = all.filter((turn) => !isOpen(turn)).length - KEEP_FINISHED;
    return all.filter((turn) => isOpen(turn) || extra-- <= 0);
}

const user = (turn: LiveTurn): Message => ({
    id: `${turn.id}.user`,
    role: 'user',
    text: turn.text,
    at: turn.at,
    ...(turn.origin !== 'app' && { origin: turn.origin }),
    ...(turn.origin === 'relay' && turn.from && { from: turn.from }),
    ...(turn.files?.length && { files: turn.files }),
    ...((turn.state === 'failed' || turn.state === 'cancelled') && {
        outcome: turn.state,
        ...(turn.steps.length && { tools: turn.steps }),
        ...(turn.saved && { saved: turn.saved })
    })
});

/** TARS spoke first: a Pulse check, a scheduled task or a worker. */
const isAlert = ({ origin }: LiveTurn) => origin === 'pulse' || origin === 'schedule';

/**
 * Saved history, plus what the live view knows and history doesn't yet: a message sent from another
 * surface a moment ago, or a reply that has just finished. Saved messages win.
 */
export function withLiveTurns(saved: Message[], turns: LiveTurn[], recent: Message[]): Message[] {
    const rows = new Map(saved.map((message) => [message.id, message]));
    for (const turn of turns) {
        const mine = user(turn);
        const known = rows.get(mine.id);
        if (!known) {
            if (!isAlert(turn)) rows.set(mine.id, mine);
        } else if (mine.outcome && !known.outcome) rows.set(mine.id, { ...mine, ...known });
        const id = `${turn.id}.assistant`;
        const answer = rows.get(id);
        // Facts are found after the reply, so a saved message can be older than its notes.
        if (answer && turn.saved) rows.set(id, { ...answer, saved: turn.saved });
        if (turn.state === 'done' && !answer)
            rows.set(id, {
                id,
                role: 'assistant',
                text: turn.reply ?? '',
                at: turn.finishedAt ?? turn.at,
                ...(isAlert(turn) && { origin: turn.origin }),
                ...(turn.steps.length && { tools: turn.steps }),
                ...(turn.saved && { saved: turn.saved })
            });
    }
    for (const message of recent) if (!rows.has(message.id)) rows.set(message.id, message);
    return [...rows.values()];
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener('abort', done, { once: true });
    });
}

/**
 * Reads turn updates until `signal` aborts. Each request is held by the host until something
 * changes, so updates arrive at once without a socket. Stops for good on an older host.
 */
export async function followTurns(
    read: (cursor: Cursor & { wait: boolean }) => Promise<unknown>,
    cursor: Cursor,
    on: {
        changes: (changes: TurnChanges, first: boolean) => void;
        trouble: (failures: number) => void;
    },
    signal: AbortSignal,
    wait = pause
): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
        const started = performance.now();
        try {
            const first = cursor.epoch === undefined;
            const next = await read({ ...cursor, wait: !first });
            if (signal.aborted || !isChanges(next)) return;
            failures = 0;
            cursor.epoch = next.epoch;
            cursor.after = next.seq;
            on.changes(next, first);
            if (!first && !next.turns.length && performance.now() - started < EMPTY_REPLY_MS)
                await wait(1000, signal);
        } catch (error) {
            if (signal.aborted) return;
            const status = (error as { status?: number }).status;
            if (status === 401 || status === 404 || status === 405) return;
            on.trouble(++failures);
            await wait(Math.min(500 * 2 ** failures, MAX_RETRY_MS), signal);
        }
    }
}

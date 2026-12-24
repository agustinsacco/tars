import { randomUUID } from 'node:crypto';
import { DLPService } from '../utils/dlp-service.js';
import { describeTool, finalTool } from './policy.js';
import type { ApprovalView } from './turn-log.js';

export const APPROVAL_TTL_MS = 10 * 60_000;
const MAX_PENDING = 10;
/** The owner must be able to read all of a change before approving it. */
const MAX_DETAIL_CHARS = 8_000;

export interface PendingCall {
    readonly turnId: string;
    readonly toolName: string;
    readonly args: unknown;
    readonly view: ApprovalView;
}

export class ApprovalError extends Error {
    constructor(
        readonly reason: 'missing' | 'settled' | 'too-long',
        message: string
    ) {
        super(message);
        this.name = 'ApprovalError';
    }
}

/**
 * Exact tool calls that wait for a tap on a surface the owner controls. Kept in memory: a restart
 * drops them, and nothing runs later than the owner expects.
 */
export class Approvals {
    private readonly pending = new Map<string, PendingCall & { timer: NodeJS.Timeout }>();

    public constructor(
        private readonly onChange: (turnId: string, view: ApprovalView) => void,
        private readonly now: () => number = Date.now
    ) {}

    /** Returns the existing card when the model repeats a call it already prepared. */
    public request(turnId: string, toolName: string, args: unknown): ApprovalView {
        const exact = JSON.stringify([toolName, args]);
        for (const call of this.pending.values())
            if (call.turnId === turnId && JSON.stringify([call.toolName, call.args]) === exact)
                return call.view;
        if (this.pending.size >= MAX_PENDING)
            throw new ApprovalError('settled', 'Too many confirmations are waiting.');
        const target = finalTool(toolName, args);
        const { label } = describeTool(toolName, args);
        // Invisible characters can reorder or hide text, so they are written out.
        const detail =
            `${target.name}\n${JSON.stringify(DLPService.scrubDeep(target.args ?? {}), null, 2)}`.replace(
                /\p{Cf}/gu,
                (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`
            );
        if (detail.length > MAX_DETAIL_CHARS)
            throw new ApprovalError(
                'too-long',
                'This change is too long to confirm on screen. Nothing was prepared. Tell the owner to ask in Chat.'
            );
        const view: ApprovalView = {
            id: randomUUID(),
            label,
            detail,
            expiresAt: new Date(this.now() + APPROVAL_TTL_MS).toISOString(),
            state: 'pending'
        };
        const timer = setTimeout(() => this.settle(view.id, 'expired'), APPROVAL_TTL_MS);
        timer.unref?.();
        this.pending.set(view.id, {
            turnId,
            toolName,
            args: structuredClone(args),
            view,
            timer
        });
        this.onChange(turnId, view);
        return view;
    }

    /** The first answer wins. The call can never be taken twice. */
    public decide(id: string, decision: 'approve' | 'decline'): PendingCall | undefined {
        const call = this.pending.get(id);
        if (!call || Date.parse(call.view.expiresAt) <= this.now()) {
            if (call) this.settle(id, 'expired');
            throw new ApprovalError(
                'missing',
                'That confirmation expired or was already answered.'
            );
        }
        this.settle(id, decision === 'approve' ? 'approved' : 'declined');
        return decision === 'approve' ? call : undefined;
    }

    /** Whether this turn prepared a change that nobody has answered yet. */
    public waiting(turnId: string): boolean {
        return [...this.pending.values()].some((call) => call.turnId === turnId);
    }

    public stop(): void {
        for (const { timer } of this.pending.values()) clearTimeout(timer);
        this.pending.clear();
    }

    private settle(id: string, state: ApprovalView['state']): void {
        const call = this.pending.get(id);
        if (!call) return;
        clearTimeout(call.timer);
        this.pending.delete(id);
        this.onChange(call.turnId, { ...call.view, state });
    }
}

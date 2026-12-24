import { withoutTurnContext, type AgentMessage } from '../harness/turn-context.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parseAgentHistory, resolveSessionHistoryPath } from '../harness/tars-engine.js';
import { SessionIdSchema, type SessionManager } from '../harness/session-manager.js';
import { DLPService } from '../utils/dlp-service.js';
import { RelayError } from './protocol.js';
import type { ConversationReader } from './relay-service.js';

export interface ConversationTurn {
    /** Index of the message in the session history file; also the paging cursor. */
    turn: number;
    role: 'user' | 'assistant' | 'tool';
    text: string;
    at?: string;
}
export interface ConversationPage {
    sessionId: string | null;
    /** Newest first. */
    turns: ConversationTurn[];
    /** Pass as `before` to read older turns; null when there are none. */
    nextBefore: number | null;
}
export interface SessionConversationReaderOptions {
    homeDir: string;
    sessionFilePath: string;
    sessionManager?: Pick<SessionManager, 'getStats'>;
    /** `channels.laneRelay.exposeConversation`; false makes the conversation unavailable. */
    exposeConversation: boolean;
}

const TOOL_RESULT_CHARS = 200;
const CUT_MARKER = '…[truncated]';
const SessionFileSchema = z.object({ sessionId: SessionIdSchema }).passthrough();

function jsonBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
function cutChars(text: string, maxChars: number): string {
    const chars = Array.from(text);
    return chars.length <= maxChars ? text : chars.slice(0, maxChars).join('') + '…';
}
function textOf(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map((part: unknown) =>
            typeof part === 'object' && part !== null && Reflect.get(part, 'type') === 'text'
                ? String(Reflect.get(part, 'text') ?? '')
                : ''
        )
        .filter(Boolean)
        .join('\n');
}
function isoOf(timestamp: number): string | undefined {
    const date = new Date(timestamp);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Projects one history message to a scrubbed turn, or null when it has nothing to show. */
function toTurn(message: AgentMessage, index: number, tools: boolean): ConversationTurn | null {
    const at = isoOf(message.timestamp);
    const turn = (role: ConversationTurn['role'], text: string): ConversationTurn | null =>
        text.trim() ? { turn: index, role, text, ...(at ? { at } : {}) } : null;
    if (message.role === 'user')
        return turn('user', DLPService.scrub(textOf(withoutTurnContext(message.content))));
    if (message.role === 'assistant') {
        const text = DLPService.scrub(textOf(message.content));
        if (!tools) return turn('assistant', text);
        const calls = message.content.flatMap((part) =>
            part.type === 'toolCall' ? [part.name] : []
        );
        const callText = calls.length ? `[tool calls: ${calls.join(', ')}]` : '';
        return turn('assistant', [text, callText].filter(Boolean).join('\n'));
    }
    if (!tools || message.role !== 'toolResult') return null;
    const result = cutChars(DLPService.scrubTextOrJson(textOf(message.content)), TOOL_RESULT_CHARS);
    return turn(
        'tool',
        `${message.toolName}${message.isError ? ' (error)' : ''}: ${result || '(no text)'}`
    );
}

/**
 * Read-only view of the owner's current main session for relay `history` and `context`. It never
 * creates a session and never writes or repairs the history file. Cursors are message indexes,
 * so appending new turns does not move older pages; a compaction rewrites the file and starts a
 * new index space.
 */
export class SessionConversationReader implements ConversationReader {
    constructor(private readonly options: SessionConversationReaderOptions) {}

    async page(
        before: number | undefined,
        limit: number,
        tools: boolean,
        maxBytes: number
    ): Promise<ConversationPage> {
        if (!this.options.exposeConversation)
            throw new RelayError('unavailable', 'The owner has not exposed the conversation');
        const sessionId = this.sessionId();
        const history = sessionId ? await this.load(sessionId) : [];
        const empty: ConversationPage = { sessionId, turns: [], nextBefore: null };
        const candidates: ConversationTurn[] = [];
        let hasOlder = false;
        for (let index = Math.min(before ?? history.length, history.length) - 1; index >= 0;) {
            const turn = toTurn(history[index], index, tools);
            index--;
            if (!turn) continue;
            if (candidates.length === limit) {
                hasOlder = true;
                break;
            }
            candidates.push(turn);
        }
        const build = (turns: ConversationTurn[], more: boolean): ConversationPage => ({
            sessionId,
            turns,
            nextBefore: more && turns.length ? turns[turns.length - 1].turn : null
        });
        const turns: ConversationTurn[] = [];
        for (const [position, candidate] of candidates.entries()) {
            const more = position < candidates.length - 1 || hasOlder;
            if (jsonBytes(build([...turns, candidate], more)) <= maxBytes) {
                turns.push(candidate);
                continue;
            }
            // A turn that does not fit after others starts the next page instead.
            if (turns.length) return build(turns, true);
            // Only a turn larger than a whole page is cut.
            const fitted = this.fit(candidate, (turn) => build([turn], more), maxBytes);
            // Not even an empty turn fits: skip it so the caller still makes progress.
            if (!fitted) return { ...empty, nextBefore: more ? candidate.turn : null };
            turns.push(fitted);
        }
        return build(turns, hasOlder);
    }

    async tail(n: number, maxChars: number): Promise<ConversationTurn[]> {
        if (!this.options.exposeConversation) return [];
        const sessionId = this.sessionId();
        if (!sessionId) return [];
        let history: AgentMessage[];
        try {
            history = await this.load(sessionId);
        } catch {
            return [];
        }
        const turns: ConversationTurn[] = [];
        for (let index = history.length - 1; index >= 0 && turns.length < n; index--) {
            const turn = toTurn(history[index], index, false);
            if (turn) turns.push({ ...turn, text: cutChars(turn.text, maxChars) });
        }
        return turns.reverse();
    }

    /** Largest prefix of the turn's text, with a marker, whose page still fits. */
    private fit(
        turn: ConversationTurn,
        page: (turn: ConversationTurn) => unknown,
        maxBytes: number
    ): ConversationTurn | null {
        const chars = Array.from(turn.text);
        const withChars = (n: number): ConversationTurn => ({
            ...turn,
            text: chars.slice(0, n).join('') + CUT_MARKER
        });
        if (jsonBytes(page(withChars(0))) > maxBytes) return null;
        let low = 0,
            high = chars.length;
        while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            if (jsonBytes(page(withChars(mid))) <= maxBytes) low = mid;
            else high = mid - 1;
        }
        return withChars(low);
    }

    /** Current main session id, without creating or loading a session into the manager. */
    private sessionId(): string | null {
        const live = this.options.sessionManager?.getStats()?.sessionId;
        if (live) return live;
        try {
            const raw: unknown = JSON.parse(fs.readFileSync(this.options.sessionFilePath, 'utf8'));
            const parsed = SessionFileSchema.safeParse(raw);
            return parsed.success ? parsed.data.sessionId : null;
        } catch {
            return null;
        }
    }

    private async load(sessionId: string): Promise<AgentMessage[]> {
        const file = resolveSessionHistoryPath(path.join(this.options.homeDir, 'chats'), sessionId);
        let data: string;
        try {
            data = await fs.promises.readFile(file, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw new RelayError('unavailable', 'Conversation history could not be read');
        }
        try {
            return parseAgentHistory(JSON.parse(data));
        } catch {
            throw new RelayError('unavailable', 'Conversation history is not readable');
        }
    }
}

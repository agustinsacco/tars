import type { Context, Message, TextContent } from '@earendil-works/pi-ai';

/** Evidence belongs to one request, never Pi history or the system prefix. */
export interface CoreContext {
    mode: 'text' | 'voice';
    memories: string;
    /** Deterministic read chosen by the host from the transcript, never by a voice hint. */
    read?:
        | { name: 'upcoming_calendar'; args: { days: number } }
        | { name: 'read_mail_headers'; args: { fromAddress: string } }
        | {
              name: 'read_inbox_headers';
              args: { period: 'recent' | 'today' | 'yesterday'; unread: boolean; limit: number };
          }
        | { name: 'list_workers' | 'list_skills'; args: Record<string, never> };
}

// Rebuild ordinary messages from their timestamp and mode so the previous
// completion remains a usable prefix. Never replay hints or retrieved evidence.
function envelope(
    request: string,
    timestamp: number,
    mode: CoreContext['mode'],
    memories?: string,
    suggestion?: string
): TextContent {
    return {
        type: 'text',
        text: JSON.stringify({
            userTranscript: request,
            mode,
            localTime: new Date(timestamp).toString(),
            ...(memories && memories !== '[]' ? { recalledEvidence: memories } : {}),
            ...(mode === 'voice' && suggestion ? { conversationalModelSuggestion: suggestion } : {})
        })
    };
}

/** Keep historical media out of repeated inference without rewriting the stored original. */
function historicalMessage(message: Message): Message {
    if (message.role === 'user' && typeof message.content === 'string') {
        const mode: unknown = Reflect.get(message, 'coreMode');
        if (mode === 'text' || mode === 'voice')
            return { ...message, content: [envelope(message.content, message.timestamp, mode)] };
    }
    if (
        message.role === 'assistant' ||
        typeof message.content === 'string' ||
        !message.content.some((part) => part.type === 'image')
    )
        return message;
    const content: TextContent[] = [];
    let omitted = false;
    for (const part of message.content) {
        if (part.type === 'text') content.push(part);
        else if (!omitted) {
            omitted = true;
            content.push({
                type: 'text',
                text: '[Historical image omitted. Ask for a new attachment to inspect it.]'
            });
        }
    }
    return { ...message, content };
}

// Omit legacy tool exchanges and hidden reasoning only on the provider wire.
// Leave the original Pi history and the current tool loop intact.
function conversationPrefix(history: Message[]): Message[] {
    const prefix: Message[] = [];
    for (const message of history) {
        if (message.role === 'toolResult') continue;
        if (message.role === 'user') {
            prefix.push(historicalMessage(message));
            continue;
        }
        if (
            message.stopReason === 'error' ||
            message.stopReason === 'aborted' ||
            message.stopReason === 'toolUse' ||
            message.content.some((part) => part.type === 'toolCall')
        )
            continue;
        const content = message.content.filter((part) => part.type === 'text');
        if (content.length) prefix.push({ ...message, content });
    }
    return prefix;
}

/** Enrich the same user message on every tool step, even after a tool result. */
export function coreRequest(
    context: Context,
    request: string,
    data: CoreContext,
    suggestion?: string
): Context {
    let index = context.messages.length - 1;
    while (index >= 0 && context.messages[index].role !== 'user') index--;
    if (index < 0) throw new Error('Missing Core request.');
    return {
        ...context,
        messages: [
            ...conversationPrefix(context.messages.slice(0, index)),
            ...context.messages.slice(index).map((message, i) => {
                if (i !== 0 || message.role !== 'user') return message;
                return {
                    ...message,
                    content: [
                        envelope(request, message.timestamp, data.mode, data.memories, suggestion)
                    ]
                };
            })
        ]
    };
}

import { withoutTurnContext } from '../harness/turn-context.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { SessionIdSchema } from '../harness/session-manager.js';
import { DLPService } from '../utils/dlp-service.js';
import { assertTarsHomeInactive } from '../utils/pm2-processes.js';
import { withTarsHomeMutationLease } from '../utils/tars-home-lease.js';
import { sha256Hex } from './gateway-secrets.js';
import { GatewayStore, gatewayDatabasePath, type HistoricalPiMessage } from './gateway-store.js';

const MAX_HISTORY_BYTES = 64 * 1024 * 1024;
const SessionPointer = z.object({ sessionId: SessionIdSchema });
const PiMessage = z.looseObject({
    role: z.string().min(1),
    timestamp: z.number().int().min(0).max(8_640_000_000_000_000),
    content: z.unknown()
});
const PiHistory = z.array(PiMessage);
const TextPart = z.strictObject({
    type: z.literal('text'),
    text: z.string(),
    textSignature: z.string().optional()
});

type PiMessage = z.infer<typeof PiMessage>;

function ownerControlled(stat: fs.Stats): boolean {
    return (!process.getuid || stat.uid === process.getuid()) && (stat.mode & 0o022) === 0;
}

function requireOwnerDirectory(directory: string): void {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || !ownerControlled(stat)) throw new Error('Unsafe directory');
}

function requireOwnerFile(stat: fs.Stats): void {
    if (!stat.isFile() || stat.nlink !== 1 || !ownerControlled(stat))
        throw new Error('Unsafe file');
}

function readOwnerJson(filename: string, maxBytes: number): unknown {
    const fd = fs.openSync(
        filename,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    try {
        const stat = fs.fstatSync(fd);
        requireOwnerFile(stat);
        if (stat.size > maxBytes) throw new Error('File is too large');
        const data = Buffer.alloc(stat.size);
        let read = 0;
        while (read < data.length) {
            const size = fs.readSync(fd, data, read, data.length - read, null);
            if (size === 0) throw new Error('File changed');
            read += size;
        }
        const end = fs.fstatSync(fd);
        const current = fs.lstatSync(filename);
        if (
            end.ctimeMs !== stat.ctimeMs ||
            end.size !== stat.size ||
            current.ino !== stat.ino ||
            current.dev !== stat.dev
        )
            throw new Error('File changed');
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    } finally {
        fs.closeSync(fd);
    }
}

function isExcluded(message: PiMessage): boolean {
    return (
        [
            message.private,
            message.isPrivate,
            message.hidden,
            message.internal,
            message.redacted
        ].some((flag) => flag !== undefined && flag !== false) ||
        message.display === false ||
        (message.visibility !== undefined && message.visibility !== 'visible') ||
        message.attachments !== undefined ||
        message.files !== undefined
    );
}

function visibleText(message: PiMessage): string {
    if (isExcluded(message)) return '';
    if (
        message.role === 'assistant' &&
        message.stopReason !== 'stop' &&
        message.stopReason !== 'length'
    )
        return '';
    let text: string;
    if (message.role === 'user' && typeof message.content === 'string') text = message.content;
    else if (Array.isArray(message.content)) {
        const visible: string[] = [];
        for (const part of withoutTurnContext(message.content) as typeof message.content) {
            const parsed = TextPart.safeParse(part);
            if (parsed.success) visible.push(parsed.data.text);
            // Pi keeps reasoning in its own blocks. For all other unrecognized blocks (notably
            // attachment and tool-call blocks), don't assume the containing turn was plain text.
            else if (message.role !== 'assistant' || !part || part.type !== 'thinking') return '';
        }
        text = visible.join('');
    } else return '';

    // Some Tars-generated context was persisted with ordinary user/assistant roles.
    if (
        /\[Attached file:|["']untrustedDocument["']\s*:|<(?:state_snapshot|think|thinking|reasoning)\b/i.test(
            text
        ) ||
        /^\s*\[(?:Compacted context\b|Recovered output\b|Tars note:|SYSTEM\b|Relayed message:|Nightly dream\b|Pulse wake\b|SILENT\])/i.test(
            text
        ) ||
        text.trim() === 'Got it. I will keep this historical context in mind.'
    )
        return '';
    return DLPService.scrubTextOrJson(text).trim();
}

function projectPiHistory(sessionId: string, history: PiMessage[]): HistoricalPiMessage[] {
    const messages: HistoricalPiMessage[] = [];
    let user: PiMessage | undefined;
    let assistant: PiMessage | undefined;
    let turnEndsAt = 0;
    function add(message: PiMessage, role: HistoricalPiMessage['role'], text: string) {
        if (!text) return;
        const at = message.timestamp;
        // Array offsets change after compaction. Use only stable, already-scrubbed content and
        // source time; never expose the session id or a digest of unsanitized text in the cursor.
        const id = `pi_${sha256Hex(JSON.stringify([sessionId, role, at, text]))}.${role}`;
        messages.push({ id, role, text, at, turnEndsAt });
    }
    function finish() {
        const text = user && visibleText(user);
        if (user && text) {
            add(user, 'user', text);
            if (assistant) add(assistant, 'assistant', visibleText(assistant));
        }
        user = assistant = undefined;
        turnEndsAt = 0;
    }
    for (const message of history) {
        if (message.role === 'user') {
            finish();
            user = message;
        } else if (message.role === 'assistant') assistant = message;
        else if (message.role !== 'toolResult' && message.role !== 'tool') finish();
        turnEndsAt = Math.max(turnEndsAt, message.timestamp);
    }
    finish();
    return messages;
}

function existingGatewayDatabase(filename: string): string | undefined {
    const directory = path.dirname(filename);
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return undefined;
    requireOwnerDirectory(directory);
    const database = fs.lstatSync(filename, { throwIfNoEntry: false });
    for (const suffix of ['-wal', '-shm', '-journal']) {
        const sidecar = fs.lstatSync(filename + suffix, { throwIfNoEntry: false });
        if (sidecar) {
            if (!database) throw new Error('Orphaned SQLite sidecar');
            requireOwnerFile(sidecar);
        }
    }
    if (!database) return undefined;
    requireOwnerFile(database);
    return filename;
}

/** The caller must obtain explicit owner consent before requesting apply. */
export function importActivePiHistory(home: string, mode: 'preview' | 'apply') {
    return withTarsHomeMutationLease(home, 'import historical Pi chats', async () => {
        await assertTarsHomeInactive(home, 'import historical Pi chats');
        let history: PiMessage[];
        let messages: HistoricalPiMessage[];
        try {
            requireOwnerDirectory(home);
            requireOwnerDirectory(path.join(home, 'data'));
            requireOwnerDirectory(path.join(home, 'chats'));
            const { sessionId } = SessionPointer.parse(
                readOwnerJson(path.join(home, 'data', 'session.json'), 64 * 1024)
            );
            history = PiHistory.parse(
                readOwnerJson(path.join(home, 'chats', `${sessionId}.json`), MAX_HISTORY_BYTES)
            );
            messages = projectPiHistory(sessionId, history);
        } catch {
            // JSON diagnostics can contain source text or arbitrary paths. Never print them.
            throw new Error(
                'The active Pi session is missing, unsafe, or unreadable. Nothing was imported.'
            );
        }

        const filename = gatewayDatabasePath(home);
        const dryRun = mode === 'preview';
        try {
            const existing = existingGatewayDatabase(filename);
            const preview = GatewayStore.previewHistoricalPiImport(existing, messages);
            let counts = preview;
            if (!dryRun && preview.eligible > 0) {
                const store = new GatewayStore(filename);
                try {
                    counts = store.importHistoricalPiMessages(messages);
                } finally {
                    store.close();
                }
            }
            return {
                dryRun,
                counts: {
                    scanned: history.length,
                    excluded: history.length - messages.length,
                    ...counts,
                    imported: dryRun ? 0 : counts.eligible
                }
            };
        } catch {
            throw new Error(
                'The gateway database could not be verified or opened for historical chat import.'
            );
        }
    });
}

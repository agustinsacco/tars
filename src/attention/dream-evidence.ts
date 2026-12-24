import { isSpokenContent, withoutTurnContext } from '../harness/turn-context.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { DLPService } from '../utils/dlp-service.js';
import logger from '../utils/logger.js';
import { type DreamEvidence, withAttentionStore } from './attention-store.js';

const LegacyMessage = z.object({
    role: z.enum(['user', 'assistant']),
    content: z.union([z.string(), z.array(z.unknown())]),
    timestamp: z.union([z.number().finite(), z.string().datetime({ offset: true })]),
    private: z.boolean().optional(),
    stopReason: z.string().optional()
});
const TextPart = z.object({ type: z.literal('text'), text: z.string() });
const EvidenceInput = z
    .object({
        id: z.string().min(1).max(200),
        at: z.string().datetime({ offset: true }),
        source: z.string().min(1).max(200),
        principal: z.enum(['owner', 'assistant', 'relay', 'worker', 'unknown']),
        text: z.string().trim().min(1)
    })
    .strict();

/** Trusted ingestion seam. Call only after the host commits a non-private source event; retry with its stable ID. */
export function recordDreamEvidence(
    home: string,
    event: DreamEvidence & { private?: boolean }
): void {
    const { private: isPrivate, ...item } = event;
    if (isPrivate) return;
    const parsed = EvidenceInput.parse(item);
    if (synthetic(parsed.text)) return;
    withAttentionStore(home, (store) =>
        store.addDreamEvidence({
            ...parsed,
            at: new Date(parsed.at).toISOString(),
            text: DLPService.scrub(parsed.text).slice(0, 4_000)
        })
    );
}

function synthetic(text: string): boolean {
    return /^\s*(?:<state_snapshot>|\[Nightly dream\b|\[Pulse wake\b)/i.test(text);
}

/** Compatibility input: actual event time, never mtime. Legacy user roles lack a verified principal. */
export async function importLegacyDreamEvidence(home: string, now: Date): Promise<void> {
    const startKey = 'legacyDreamImportStart';
    const cutoff = withAttentionStore(home, (store) =>
        store.transaction(() => {
            const existing = store.getState(startKey);
            if (typeof existing === 'number') return existing;
            const start = now.getTime() - 24 * 60 * 60_000;
            store.setState(startKey, start);
            return start;
        })
    );
    const directory = path.join(home, 'chats');
    const names = await fs
        .readdir(directory, { withFileTypes: true })
        .catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return [];
            throw error;
        });
    for (const entry of names) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const raw = await fs
            .readFile(path.join(directory, entry.name), 'utf8')
            .catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return '';
                throw error;
            });
        if (!raw) continue;
        let messages: unknown;
        try {
            messages = JSON.parse(raw) as unknown;
        } catch {
            logger.warn(
                'Dream skipped an unreadable legacy conversation; the original file is unchanged'
            );
            continue;
        }
        if (!Array.isArray(messages)) continue;
        const eligible: DreamEvidence[] = [];
        let spoken = false;
        for (const message of messages) {
            const parsed = LegacyMessage.safeParse(message);
            if (!parsed.success) continue;
            const { role, timestamp, content, private: isPrivate, stopReason } = parsed.data;
            if (role === 'user') spoken = isSpokenContent(content);
            if (spoken) continue;
            const at = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp);
            if (at < cutoff || at > now.getTime() || !Number.isFinite(at) || isPrivate) continue;
            if (stopReason === 'aborted' || stopReason === 'error' || stopReason === 'length')
                continue;
            const text = (
                typeof content === 'string'
                    ? content
                    : (withoutTurnContext(content) as unknown[])
                          .flatMap((part: unknown) => {
                              const item = TextPart.safeParse(part);
                              return item.success ? [item.data.text] : [];
                          })
                          .join('\n')
            ).trim();
            if (!text || synthetic(text)) continue;
            const timestampIso = new Date(at).toISOString();
            const id = createHash('sha256')
                .update(JSON.stringify([entry.name, timestampIso, role, text]))
                .digest('hex');
            eligible.push({
                id: `legacy:${id.slice(0, 48)}`,
                at: timestampIso,
                source: `legacy-chat:${entry.name}`,
                principal: role === 'assistant' ? 'assistant' : 'unknown',
                text: DLPService.scrub(text).slice(0, 4_000)
            });
        }
        if (eligible.length)
            withAttentionStore(home, (store) =>
                store.transaction(() => {
                    for (const event of eligible) store.addDreamEvidence(event);
                })
            );
    }
}

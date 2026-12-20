import { type Delivery, withAttentionStore } from './attention-store.js';
import { getAttentionQuietHours } from './attention-service.js';
import type { Config } from '../config/config.js';
import { DLPService } from '../utils/dlp-service.js';

export class DeliveryNotSentError extends Error {}

export type AttentionSender = (
    destination: Delivery['destination'],
    content: string
) => Promise<string | void>;

/** Inbox is always local; the only existing explicitly addressed fallback is an enabled owner DM. */
export function attentionDestination(
    config: Pick<Config, 'channels' | 'primaryChannel'>
): 'discord' | undefined {
    if (config.primaryChannel === 'discord' && config.channels?.discord?.enabled) return 'discord';
    return undefined;
}

function quietNow(home: string, now: Date): boolean {
    const { enabled, zone } = getAttentionQuietHours(home);
    if (!enabled) return false;
    const hour = Number(
        new Intl.DateTimeFormat('en', { hour: '2-digit', hourCycle: 'h23', timeZone: zone }).format(
            now
        )
    );
    return hour >= 22 || hour < 7;
}

export async function drainAttentionOutbox(
    home: string,
    send: AttentionSender,
    taskRevisions: () => Promise<ReadonlyMap<string, string>>,
    now: () => Date = () => new Date()
): Promise<void> {
    const pending = withAttentionStore(home, (store) =>
        store.transaction(() => {
            const at = now();
            store.recoverDeliveries(at);
            return store.dueDeliveries(at);
        })
    );
    if (!pending.length || quietNow(home, now())) return;

    const digests = new Map<Delivery['destination'], Delivery[]>();
    // Independent Pulse notices can still dispatch if the compatibility task file is unreadable.
    const groups: Delivery[][] = [];
    for (const row of pending) {
        if (!row.digest) {
            groups.push([row]);
            continue;
        }
        let batch = digests.get(row.destination);
        if (!batch || batch.length === 10) {
            batch = [];
            digests.set(row.destination, batch);
            groups.push(batch);
        }
        batch.push(row);
    }
    for (const group of groups.sort(
        (a, b) => Number(a.some((row) => row.taskId)) - Number(b.some((row) => row.taskId))
    )) {
        const revisions = group.some((row) => row.taskId) ? await taskRevisions() : undefined;
        const at = now();
        if (quietNow(home, at)) return;
        const valid = withAttentionStore(home, (store) =>
            store.transaction(() =>
                group.filter((row) => {
                    if (row.expiresAt && row.expiresAt <= at.toISOString()) {
                        store.suppressDelivery(row.id, 'Notice expired');
                        return false;
                    }
                    if (row.taskId && revisions?.get(row.taskId) !== row.taskRevision) {
                        store.suppressDelivery(row.id, 'Calendar task changed or was removed');
                        return false;
                    }
                    return true;
                })
            )
        );
        if (!valid.length) continue;
        const { token, ids } = withAttentionStore(home, (store) =>
            store.claimDeliveries(
                valid.map((row) => row.id),
                at
            )
        );
        const claimed = valid.filter((row) => ids.includes(row.id));
        if (!claimed.length) continue;
        const content = claimed[0].digest
            ? `## Scheduled task digest\n\n${claimed.map((row) => `- **${row.title}** — ${row.detail.slice(0, 600)}`).join('\n')}`
            : claimed[0].detail;
        let state: 'delivered' | 'not-sent' | 'unknown';
        let detail: string | undefined;
        let deadline: NodeJS.Timeout | undefined;
        try {
            const timeout = new Promise<never>((_, reject) => {
                deadline = setTimeout(
                    () => reject(new Error('Delivery timed out without a receipt')),
                    60_000
                );
                deadline.unref();
            });
            // A timed-out transport may still commit. Record unknown; never retry it automatically.
            detail =
                (await Promise.race([send(claimed[0].destination, content), timeout])) ?? undefined;
            state = 'delivered';
        } catch (error) {
            state = error instanceof DeliveryNotSentError ? 'not-sent' : 'unknown';
            detail = DLPService.scrub(error instanceof Error ? error.message : String(error)).slice(
                0,
                400
            );
        } finally {
            if (deadline) clearTimeout(deadline);
        }
        withAttentionStore(home, (store) => store.settleDeliveries(token, state, now(), detail));
    }
}

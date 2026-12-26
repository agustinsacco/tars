import { createHash } from 'node:crypto';
import type { Announcement } from '../harness/harness.js';
import { type Alert, alertMessage, alertRecord } from './alert.js';
import { type AttentionNotice, type Delivery, withAttentionStore } from './attention-store.js';
import { getAttentionQuietHours } from './attention-service.js';
import type { Config } from '../config/config.js';
import { DLPService } from '../utils/dlp-service.js';

export class DeliveryNotSentError extends Error {}

/** One message to the owner, on every surface at once. */
export interface OutgoingAlert extends Announcement {
    readonly destination: Delivery['destination'];
}

export type AttentionSender = (alert: OutgoingAlert) => Promise<string | void>;

/** Every alert joins the shared conversation. An enabled owner DM on Discord also gets it. */
export function attentionDestination(
    config: Pick<Config, 'channels' | 'primaryChannel'>
): Delivery['destination'] {
    return config.primaryChannel === 'discord' && config.channels?.discord?.enabled
        ? 'discord'
        : 'chat';
}

/** News that TARS found on its own. After a day it is old and is not sent any more. */
export function alertNotice(
    id: string,
    alert: Alert,
    config: Pick<Config, 'channels' | 'primaryChannel'>,
    now: Date
): AttentionNotice {
    return {
        id,
        ...alert,
        at: now.toISOString(),
        destination: attentionDestination(config),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60_000).toISOString()
    };
}

const DIGEST_LINES = 10;

function outgoing(rows: readonly Delivery[]): OutgoingAlert {
    const [first] = rows;
    const digest = Boolean(first.digest);
    const list = (text: (row: Delivery) => string) =>
        `**Digest: ${rows.length} ${rows.length === 1 ? 'update' : 'updates'}**\n\n${rows.map(text).join('\n')}`;
    return {
        id: `alert_${createHash('sha256')
            .update(JSON.stringify(rows.map(({ id }) => id)))
            .digest('hex')
            .slice(0, 40)}`,
        origin: /^(?:pulse|initiative):/u.test(first.id) ? 'pulse' : 'schedule',
        destination: first.destination,
        message: digest
            ? list((row) => {
                  const point = row.detail.split('\n').find((line) => line.startsWith('- '));
                  return `- **${row.title}**${point ? `: ${point.slice(2)}` : ''}`;
              })
            : alertMessage(first),
        record: digest ? rows.map(alertRecord).join('\n\n') : alertRecord(first)
    };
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
        if (!batch || batch.length === DIGEST_LINES) {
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
            detail = (await Promise.race([send(outgoing(claimed)), timeout])) ?? undefined;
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

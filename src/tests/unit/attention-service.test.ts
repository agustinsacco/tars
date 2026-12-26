import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    handleAttention,
    putAttentionItem,
    setAttentionQuietHours
} from '../../attention/attention-service.js';
import { withAttentionStore, type AttentionNotice } from '../../attention/attention-store.js';
import { DeliveryNotSentError, drainAttentionOutbox } from '../../attention/delivery-outbox.js';
import { configure } from '../../companion/preferences.js';
import { cutoverLegacyMemory } from '../../memory/ledger-bridge.js';
import { closeMemoryLedgers, openMemoryLedger } from '../../memory/ledger.js';
import { WorkspaceStore } from '../../memory/workspace-store.js';

let home: string;
const noTasks = async () => new Map<string, string>();

beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'tars-attention-'));
});
afterEach(async () => {
    closeMemoryLedgers();
    await fs.rm(home, { recursive: true, force: true });
});

function insert(notice: AttentionNotice): void {
    withAttentionStore(home, (store) => store.transaction(() => store.addNotice(notice)));
}

function report(id: string, at: string): AttentionNotice {
    return { id, title: 'Report', detail: 'A real result.', at, destination: 'discord' };
}

describe('handleAttention', () => {
    it('creates, edits, pauses, resumes and deletes a deterministic reminder in the existing task store', async () => {
        const schedule = '2035-09-08T09:00:00-04:00';
        const created = (await handleAttention(home, 'POST', '/v2/calendar', {
            title: 'Review',
            prompt: 'Check the invoice',
            mode: 'notify',
            schedule
        })) as { id: string };
        expect(created).toMatchObject({
            kind: 'reminder',
            enabled: true,
            schedule,
            nextRun: '2035-09-08T13:00:00.000Z'
        });
        const route = `/v2/calendar/${created.id}`;
        expect(await handleAttention(home, 'PATCH', route, { enabled: false })).toMatchObject({
            enabled: false
        });
        expect(
            await handleAttention(home, 'PATCH', route, { title: 'Edited', enabled: true })
        ).toMatchObject({ title: 'Edited', enabled: true });
        expect(await handleAttention(home, 'GET', '/v2/calendar', null)).toMatchObject({
            tasks: [{ id: created.id, title: 'Edited' }]
        });
        expect(await handleAttention(home, 'DELETE', route, null)).toEqual({
            id: created.id,
            deleted: true
        });
        expect(await handleAttention(home, 'GET', '/v2/calendar', null)).toEqual({ tasks: [] });
    });

    it('rejects guessed times, past instants, unknown input and edits that inject a legacy script', async () => {
        const body = { title: 'Check', prompt: 'Check status', mode: 'notify' };
        await expect(
            handleAttention(home, 'POST', '/v2/calendar', { ...body, schedule: 'tomorrow' })
        ).rejects.toThrow();
        await expect(
            handleAttention(home, 'POST', '/v2/calendar', {
                ...body,
                schedule: '2000-09-08T09:00:00Z'
            })
        ).rejects.toThrow();
        await expect(
            handleAttention(home, 'POST', '/v2/calendar', {
                ...body,
                schedule: '0 9 * * 1',
                monitorScript: 'echo legacy'
            })
        ).rejects.toThrow();
        const task = (await handleAttention(home, 'POST', '/v2/calendar', {
            ...body,
            schedule: '0 9 * * 1',
            kind: 'agent'
        })) as { id: string };
        await expect(
            handleAttention(home, 'PATCH', `/v2/calendar/${task.id}`, {
                monitorScript: 'echo legacy'
            })
        ).rejects.toThrow();
    });

    it('enforces durable, idempotent review actions without treating an alert as an approval', async () => {
        const at = new Date(0).toISOString();
        putAttentionItem(home, {
            id: 'proposal',
            title: 'Review',
            detail: 'A real proposal.',
            at,
            requiresApproval: true
        });
        putAttentionItem(home, {
            id: 'expired',
            title: 'Old proposal',
            detail: 'No longer valid.',
            at,
            requiresApproval: true,
            expiresAt: new Date(1_000).toISOString()
        });
        insert(report('notice', at));
        await expect(
            handleAttention(home, 'POST', '/v2/inbox/notice', { action: 'approve' })
        ).rejects.toThrow('not available');
        await expect(
            handleAttention(home, 'POST', '/v2/inbox/expired', { action: 'approve' })
        ).rejects.toThrow('not available');
        expect(
            await handleAttention(home, 'POST', '/v2/inbox/proposal', { action: 'approve' })
        ).toMatchObject({ state: 'approved' });
        expect(
            await handleAttention(home, 'POST', '/v2/inbox/proposal', { action: 'approve' })
        ).toMatchObject({ state: 'approved' });
        await expect(
            handleAttention(home, 'POST', '/v2/inbox/proposal', { action: 'decline' })
        ).rejects.toThrow('not available');
        expect(
            await handleAttention(home, 'POST', '/v2/inbox/notice', { action: 'dismiss' })
        ).toMatchObject({ state: 'dismissed' });
        const result = await handleAttention(home, 'GET', '/v2/inbox', null);
        expect(result).not.toMatchObject({
            items: expect.arrayContaining([expect.objectContaining({ id: 'notice' })])
        });
        expect(withAttentionStore(home, (store) => store.dueDeliveries(new Date()))).toHaveLength(
            0
        );
    });

    it('saves a Dream proposal to memory when the owner approves it, once', async () => {
        await new WorkspaceStore(home).ensure();
        configure(home, { origin: 'https://tars.example.ts.net', port: 8443, enabled: true });
        cutoverLegacyMemory(home, { dryRun: false });
        const propose = (id: string, title: string) =>
            putAttentionItem(home, {
                id,
                title,
                detail: 'Prefers morning flights.\n\nEvidence: 2030-01-01 · owner · app · e1',
                at: new Date(0).toISOString(),
                requiresApproval: true
            });
        propose('dream:one', 'Dream skill: Booking travel');
        propose('dream:two', 'Dream fact: Not this one');
        propose('other', 'Dream fact: Not from Dream');
        const act = (id: string, action: string) =>
            handleAttention(home, 'POST', `/v2/inbox/${encodeURIComponent(id)}`, { action });
        await act('dream:one', 'approve');
        await act('dream:one', 'approve');
        await act('dream:two', 'decline');
        await act('other', 'approve');
        await expect(act('dream:two', 'approve')).rejects.toThrow('not available');
        const saved = openMemoryLedger(home)
            .list()
            .filter(({ value }) => /flights|Not /.test(value));
        expect(saved).toMatchObject([
            { kind: 'lesson', value: 'Booking travel: Prefers morning flights.' }
        ]);
    });
});

describe('attention delivery outbox', () => {
    it('recovers an expired dispatch lease as unknown without replaying it', async () => {
        const at = new Date('2026-09-08T00:00:00Z');
        insert(report('crash', at.toISOString()));
        withAttentionStore(home, (store) => store.claimDeliveries(['crash'], at));
        const send = vi.fn();
        const recoveredAt = new Date('2026-09-08T00:06:00Z');
        await drainAttentionOutbox(home, send, noTasks, () => recoveredAt);
        expect(send).not.toHaveBeenCalled();
        expect(withAttentionStore(home, (store) => store.listInbox(recoveredAt))).toMatchObject([
            { state: 'delivery-unknown' }
        ]);
    });

    it('retries only definite failures with backoff, eventually exposing delivery failed', async () => {
        const at = new Date('2026-09-08T00:00:00Z');
        insert(report('missed', at.toISOString()));
        const send = vi.fn().mockRejectedValue(new DeliveryNotSentError('Route unavailable'));
        const drainAt = async (minutes: number) =>
            drainAttentionOutbox(
                home,
                send,
                noTasks,
                () => new Date(at.getTime() + minutes * 60_000)
            );
        await drainAt(0);
        await drainAt(0.5);
        expect(send).toHaveBeenCalledOnce();
        for (const minutes of [1, 3, 7, 15, 60]) await drainAt(minutes);
        expect(send).toHaveBeenCalledTimes(5);
        expect(withAttentionStore(home, (store) => store.listInbox(new Date()))).toMatchObject([
            { state: 'delivery-failed' }
        ]);
    });

    it('honors quiet hours in the selected zone and never sends stale task revisions', async () => {
        const night = new Date('2026-09-08T03:00:00Z');
        const morning = new Date('2026-09-08T11:00:00Z');
        setAttentionQuietHours(home, { enabled: true, zone: 'UTC' });
        insert(report('valid', night.toISOString()));
        insert({
            ...report('outdated', night.toISOString()),
            task: { id: 'edited', revision: 'old' }
        });
        const send = vi.fn().mockResolvedValue('confirmed');
        const tasks = async () => new Map([['edited', 'new']]);
        await drainAttentionOutbox(home, send, tasks, () => night);
        expect(send).not.toHaveBeenCalled();
        expect(withAttentionStore(home, (store) => store.listInbox(night))).toHaveLength(2);
        await drainAttentionOutbox(home, send, tasks, () => morning);
        expect(send).toHaveBeenCalledExactlyOnceWith({
            id: expect.stringMatching(/^alert_[0-9a-f]{40}$/),
            origin: 'schedule',
            destination: 'discord',
            message: '**Report**\n\nA real result.',
            record: '**Report**\n\nA real result.'
        });
        expect(withAttentionStore(home, (store) => store.dueDeliveries(morning))).toHaveLength(0);
    });

    it('waits for digest availability and batches entries to one confirmed send', async () => {
        const before = new Date('2026-09-08T01:00:00Z');
        const due = new Date('2026-09-08T09:00:00Z');
        insert({
            ...report('digest-one', before.toISOString()),
            detail: 'First item',
            digest: true,
            availableAt: due.toISOString()
        });
        insert({
            ...report('digest-two', before.toISOString()),
            detail: 'Second item',
            digest: true,
            availableAt: due.toISOString()
        });
        const send = vi.fn().mockResolvedValue('confirmed');
        await drainAttentionOutbox(home, send, noTasks, () => before);
        expect(send).not.toHaveBeenCalled();
        expect(withAttentionStore(home, (store) => store.listInbox(before))).toHaveLength(0);
        await drainAttentionOutbox(home, send, noTasks, () => due);
        await drainAttentionOutbox(home, send, noTasks, () => due);
        expect(send).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                message: expect.stringMatching(/^\*\*Digest: 2 updates\*\*/),
                record: expect.stringMatching(/First item[\s\S]+Second item/)
            })
        );
    });
});

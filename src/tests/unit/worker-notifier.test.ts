import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withAttentionStore } from '../../attention/attention-store.js';
import type { Announcement } from '../../harness/harness.js';
import { createWorkerNotifier } from '../../supervisor/bootstrap.js';

let home: string;
beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-worker-'));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it('gives a worker report the layout of an alert, and one ID for a repeated send', async () => {
    const announce = vi.fn((_alert: Announcement, send: () => Promise<void>) => send());
    const notifyTo = vi.fn(async (_channel: string, _message: string) => undefined);
    const notifier = createWorkerNotifier(home, { announce }, { notifyTo });
    const points = ['Tests pass.', 'The build is green.', 'Two files changed.', 'Lint is clean.'];
    const content = `**📬 Relay — completed**\n${points.join(' ')}`;
    for (let i = 0; i < 2; i++) await notifier.notifyTo('discord', content, 'event-1');
    const [first, second] = announce.mock.calls.map(([alert]) => alert);
    expect(second.id).toBe(first.id);
    expect(first.id).toMatch(/^worker_[0-9a-f]{40}$/);
    expect(notifyTo).toHaveBeenCalledWith('discord', first.message);
    expect(first.message.split('\n').slice(0, 5)).toEqual([
        '**📬 Relay — completed**',
        '',
        '- Tests pass.',
        '- The build is green.',
        '- Two files changed.'
    ]);
    expect(first.message).not.toContain('Lint is clean');
    expect(first.record).toContain('Lint is clean');
    const inbox = withAttentionStore(home, (store) => store.listInbox(new Date()));
    expect(inbox).toHaveLength(1);
    expect(inbox[0].detail).toContain('Lint is clean');
});

it('does not show a report as delivered when it was not sent', async () => {
    const announce = (_alert: Announcement, send: () => Promise<void>) => send();
    const notifyTo = async () => Promise.reject(new Error('offline'));
    const notifier = createWorkerNotifier(home, { announce }, { notifyTo });
    await expect(notifier.notifyTo('discord', '**Relay**\nDone.', 'event-1')).rejects.toThrow();
    expect(withAttentionStore(home, (store) => store.listInbox(new Date()))).toEqual([]);
});

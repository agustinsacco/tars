import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withAttentionStore } from '../../attention/attention-store.js';
import { recordDreamEvidence } from '../../attention/dream-evidence.js';
import type { Config } from '../../config/config.js';
import { ExecutionBusyError } from '../../harness/execution-busy-error.js';
import {
    digestPulseReply,
    extractPulseMarker,
    isSilentPulseReply,
    localDay,
    PulseService
} from '../../supervisor/pulse-service.js';
import type { Supervisor } from '../../harness/supervisor.js';

const clock = new Date('2026-09-08T12:00:00');
const since = (minutes: number): Date => new Date(clock.getTime() + minutes * 60_000);
const notify = (message: string): string => JSON.stringify({ status: 'notify', message });
let home: string;
let config: Config;
const executeWorkerEvent = vi.fn();
const executeTask = vi.fn();
const isBusy = vi.fn();

function newService(): PulseService {
    return new PulseService(
        { executeWorkerEvent, executeTask, isBusy } as unknown as Supervisor,
        config
    );
}

function savedState(): unknown {
    return withAttentionStore(home, (store) => store.getState('pulse'));
}

async function writeHeartbeat(directives: string): Promise<void> {
    await fs.mkdir(path.join(home, 'workspace'), { recursive: true });
    await fs.writeFile(path.join(home, 'workspace', 'HEARTBEAT.md'), directives);
}

beforeEach(async () => {
    vi.resetAllMocks();
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'tars-pulse-'));
    config = {
        homeDir: home,
        pulse: {
            enabled: true,
            floorSec: 60,
            ceilingSec: 960,
            activeHoursStart: 0,
            activeHoursEnd: 0,
            maxWakesPerDay: 60,
            dreamEnabled: false,
            dreamHour: 3
        }
    } as Config;
    executeWorkerEvent.mockResolvedValue('[SILENT]');
    executeTask.mockResolvedValue('[SILENT]');
});

afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
});

describe('PulseService', () => {
    it('commits one changed decision to Inbox before delivery and never gives the agent a send path', async () => {
        await writeHeartbeat('## Review\n- The supplier watch is awaiting credentials.');
        config.primaryChannel = 'discord';
        Object.assign(config, { channels: { discord: { enabled: true } } });
        executeTask
            .mockResolvedValueOnce(notify('Supplier watch is blocked.'))
            .mockResolvedValueOnce('[SILENT]')
            .mockResolvedValue(notify('Supplier watch is blocked.'));
        const service = newService();
        expect(await service.runOnce(clock)).toBe('ran-changed');
        expect(withAttentionStore(home, (store) => store.dueDeliveries(clock))).toHaveLength(1);
        expect(await service.runOnce(since(1))).toBe('ran-silent');
        expect(await newService().runOnce(since(2))).toBe('ran-unchanged');
        expect(withAttentionStore(home, (store) => store.listInbox(since(2)))).toMatchObject([
            { title: 'Pulse', detail: 'Supplier watch is blocked.', state: 'delivered' }
        ]);
        // Tools for the check itself; the host alone decides what reaches the owner.
        expect(executeWorkerEvent).not.toHaveBeenCalled();
        expect(executeTask).toHaveBeenCalledWith(expect.any(String), {
            origin: 'pulse',
            preemptible: true,
            timeoutMs: 15 * 60_000
        });
        expect(savedState()).toMatchObject({ tickCount: 3, currentDelayMs: 240_000 });
    });

    it('records local notices even with no Discord, while meaningful numbers are preserved', async () => {
        await writeHeartbeat('- Review appointment changes.');
        executeTask
            .mockResolvedValueOnce(notify('Appointment moved to 10:00.'))
            .mockResolvedValueOnce(notify('Appointment moved to 11:00.'));
        const service = newService();
        expect(await service.runOnce(clock)).toBe('ran-changed');
        expect(await service.runOnce(since(1))).toBe('ran-changed');
        expect(withAttentionStore(home, (store) => store.listInbox(since(1)))).toHaveLength(2);
        expect(withAttentionStore(home, (store) => store.dueDeliveries(since(1)))).toHaveLength(0);
    });

    it('does not call inference on an empty checklist or during quiet hours, busy work or exhausted budget', async () => {
        const service = newService();
        expect(await service.runOnce(clock)).toBe('skipped-empty');
        await writeHeartbeat('- Review.');
        Object.assign(config.pulse, { activeHoursStart: 22, activeHoursEnd: 7 });
        expect(await service.runOnce(clock)).toBe('skipped-quiet-hours');
        Object.assign(config.pulse, { activeHoursStart: 0, activeHoursEnd: 0, maxWakesPerDay: 1 });
        isBusy.mockReturnValueOnce(true);
        expect(await service.runOnce(clock)).toBe('skipped-busy');
        executeTask.mockRejectedValueOnce(new ExecutionBusyError());
        expect(await service.runOnce(clock)).toBe('skipped-busy');
        expect(await service.runOnce(clock)).toBe('ran-silent');
        expect(await service.runOnce(clock)).toBe('skipped-budget');
        expect(savedState()).toMatchObject({ wakesToday: 1 });
    });

    it('parks after malformed replies and stores exactly one durable review notice', async () => {
        await writeHeartbeat('- Review.');
        executeTask.mockResolvedValue('not a structured decision');
        const service = newService();
        for (let i = 0; i < 5; i++) expect(await service.runOnce(since(i))).toBe('error');
        expect(await newService().runOnce(since(6))).toBe('skipped-parked');
        expect(withAttentionStore(home, (store) => store.listInbox(since(6)))).toMatchObject([
            { title: 'Pulse paused', detail: expect.stringContaining('5 consecutive wake errors') }
        ]);
        executeTask.mockResolvedValue('[SILENT]');
        expect(await service.runOnce(since(24 * 60))).toBe('ran-silent');
    });

    it('does not issue a decision if prior state cannot be read', async () => {
        await writeHeartbeat('- Review.');
        await fs.mkdir(path.join(home, 'data'), { recursive: true });
        await fs.writeFile(path.join(home, 'data', 'pulse.json'), 'invalid');
        expect(await newService().runOnce(clock)).toBe('error');
        expect(executeTask).not.toHaveBeenCalled();
    });
});

describe('PulseService Dream evidence', () => {
    async function writeLegacy(name: string, messages: unknown[]): Promise<void> {
        const file = path.join(home, 'chats', name);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, JSON.stringify(messages));
        await fs.utimes(file, new Date(0), new Date(0));
    }

    it('uses the actual chronology and attribution, excluding snapshots, tools, private and future records', async () => {
        Object.assign(config.pulse, { dreamEnabled: true });
        await writeLegacy('z-early.json', [
            { role: 'user', content: 'Unattributed user line', timestamp: since(-30).getTime() },
            {
                role: 'user',
                content: '<state_snapshot>synthetic summary fixture</state_snapshot>',
                timestamp: since(-25).getTime()
            },
            { role: 'user', content: 'stale line', timestamp: since(-1_500).getTime() },
            { role: 'toolResult', content: 'tool noise', timestamp: since(-20).getTime() },
            { role: 'user', content: 'unattributed without time' }
        ]);
        await writeLegacy('a-late.json', [
            {
                role: 'assistant',
                content: [{ type: 'text', text: 'Agent context' }],
                timestamp: since(-10).getTime()
            },
            { role: 'user', content: 'future line', timestamp: since(1).getTime() }
        ]);
        recordDreamEvidence(home, {
            id: 'owner-1',
            source: 'v2-owner',
            principal: 'owner',
            at: since(-20).toISOString(),
            text: 'Verified owner correction'
        });
        recordDreamEvidence(home, {
            id: 'private-1',
            source: 'v2-owner',
            principal: 'owner',
            at: since(-19).toISOString(),
            text: 'private content',
            private: true
        });
        recordDreamEvidence(home, {
            id: 'relay-1',
            source: 'relay',
            principal: 'relay',
            at: since(-5).toISOString(),
            text: 'Relay observation'
        });
        executeWorkerEvent.mockResolvedValue(
            JSON.stringify({
                candidates: [
                    {
                        kind: 'fact',
                        title: 'Correction',
                        detail: 'Review the correction.',
                        evidenceIds: ['owner-1']
                    }
                ]
            })
        );

        expect(await newService().runOnce(clock)).toBe('skipped-empty');
        const [prompt] = executeWorkerEvent.mock.calls[0];
        expect(prompt).toContain('"principal":"unknown","text":"Unattributed user line"');
        expect(prompt).toContain('"principal":"owner","text":"Verified owner correction"');
        expect(prompt).toContain('"principal":"relay","text":"Relay observation"');
        expect(prompt.indexOf('Unattributed user line')).toBeLessThan(
            prompt.indexOf('Verified owner correction')
        );
        expect(prompt.indexOf('Verified owner correction')).toBeLessThan(
            prompt.indexOf('Agent context')
        );
        expect(prompt).not.toMatch(
            /synthetic summary fixture|stale line|tool noise|without time|private content|future line/u
        );
        expect(withAttentionStore(home, (store) => store.listInbox(clock))).toMatchObject([
            {
                title: 'Dream fact: Correction',
                state: 'needs-approval',
                detail: expect.stringContaining('owner · v2-owner · owner-1')
            }
        ]);
        expect(withAttentionStore(home, (store) => store.pendingDreamEvidence(clock))).toHaveLength(
            0
        );
        expect(savedState()).toMatchObject({ lastDreamDay: localDay(clock) });
        expect(executeTask).not.toHaveBeenCalled();
    });

    it('retries a failed batch without advancing the checkpoint or inventing a candidate', async () => {
        Object.assign(config.pulse, { dreamEnabled: true });
        recordDreamEvidence(home, {
            id: 'real-1',
            source: 'v2-owner',
            principal: 'owner',
            at: clock.toISOString(),
            text: 'A preference'
        });
        executeWorkerEvent
            .mockResolvedValueOnce(
                JSON.stringify({
                    candidates: [
                        {
                            kind: 'fact',
                            title: 'Bad',
                            detail: 'Speculation',
                            evidenceIds: ['invented']
                        }
                    ]
                })
            )
            .mockResolvedValueOnce('{"candidates":[]}');
        expect(await newService().runOnce(clock)).toBe('skipped-empty');
        expect(withAttentionStore(home, (store) => store.pendingDreamEvidence(clock))).toHaveLength(
            1
        );
        expect(await newService().runOnce(since(4))).toBe('skipped-empty');
        expect(executeWorkerEvent).toHaveBeenCalledOnce();
        expect(await newService().runOnce(since(16))).toBe('skipped-empty');
        expect(executeWorkerEvent).toHaveBeenCalledTimes(2);
        expect(withAttentionStore(home, (store) => store.pendingDreamEvidence(clock))).toHaveLength(
            0
        );
        expect(withAttentionStore(home, (store) => store.listInbox(clock))).toHaveLength(0);
    });

    it('does not spend a model call on Dream without new evidence', async () => {
        Object.assign(config.pulse, { dreamEnabled: true });
        await fs.mkdir(path.join(home, 'workspace'), { recursive: true });
        await fs.writeFile(path.join(home, 'workspace', 'MEMORY.md'), 'Unchanged memory.');
        expect(await newService().runOnce(clock)).toBe('skipped-empty');
        expect(savedState()).toMatchObject({ lastDreamDay: localDay(clock) });
        expect(executeWorkerEvent).not.toHaveBeenCalled();
    });
});

describe('Pulse helpers', () => {
    it('requires an exact silent signal and hashes meaningful numeric changes', () => {
        expect(isSilentPulseReply('[SILENT]')).toBe(true);
        expect(isSilentPulseReply('')).toBe(false);
        expect(isSilentPulseReply('Something failed.\n[SILENT]')).toBe(false);
        expect(digestPulseReply('Appointment at 10:00')).not.toBe(
            digestPulseReply('Appointment at 11:00')
        );
        expect(digestPulseReply(' Appointment  confirmed.')).toBe(
            digestPulseReply('appointment confirmed.')
        );
        expect(extractPulseMarker('Reviewed 3 tasks. Next line.')).toBe('Reviewed 3 tasks.');
    });
});

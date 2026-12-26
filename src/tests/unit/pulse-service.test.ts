import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withAttentionStore } from '../../attention/attention-store.js';
import type { Config } from '../../config/config.js';
import { ExecutionBusyError } from '../../harness/execution-busy-error.js';
import {
    digestPulseReply,
    isSilentPulseReply,
    PulseService
} from '../../supervisor/pulse-service.js';
import type { Supervisor } from '../../harness/supervisor.js';

const clock = new Date('2026-09-08T12:00:00');
const since = (minutes: number): Date => new Date(clock.getTime() + minutes * 60_000);
const notify = (message: string): string => JSON.stringify({ status: 'notify', message });
let home: string;
let config: Config;
const executeTask = vi.fn();
const isBusy = vi.fn();

/** The tool that the next runs use to check the list. */
let tool: string | undefined;

function newService(): PulseService {
    const run: Supervisor['executeTask'] = (prompt, options) => {
        if (tool) options?.onTool?.(tool);
        return executeTask(prompt, options) as Promise<string>;
    };
    return new PulseService({ executeTask: run, isBusy } as unknown as Supervisor, config);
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
    tool = 'read';
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'tars-pulse-'));
    config = {
        homeDir: home,
        pulse: {
            enabled: true,
            floorSec: 60,
            ceilingSec: 960,
            activeHoursStart: 0,
            activeHoursEnd: 0,
            maxWakesPerDay: 60
        }
    } as Config;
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
            { title: 'Supplier watch is blocked', detail: '', state: 'delivered' }
        ]);
        // Tools for the check itself; the host alone decides what reaches the owner.
        expect(executeTask).toHaveBeenCalledWith(expect.any(String), {
            origin: 'pulse',
            preemptible: true,
            timeoutMs: 15 * 60_000,
            about: '- The supplier watch is awaiting credentials.',
            onTool: expect.any(Function)
        });
        expect(savedState()).toMatchObject({ tickCount: 3, currentDelayMs: 240_000 });
    });

    it('sends to the conversation even with no Discord, while meaningful numbers are preserved', async () => {
        await writeHeartbeat('- Review appointment changes.');
        executeTask
            .mockResolvedValueOnce(notify('Appointment moved to 10:00.'))
            .mockResolvedValueOnce(notify('Appointment moved to 11:00.'));
        const service = newService();
        expect(await service.runOnce(clock)).toBe('ran-changed');
        expect(await service.runOnce(since(1))).toBe('ran-changed');
        expect(withAttentionStore(home, (store) => store.listInbox(since(1)))).toHaveLength(2);
        expect(withAttentionStore(home, (store) => store.dueDeliveries(since(1)))).toMatchObject([
            { destination: 'chat' },
            { destination: 'chat' }
        ]);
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
            {
                title: 'Pulse is paused until tomorrow',
                detail: '- 5 consecutive wake errors.'
            }
        ]);
        executeTask.mockResolvedValue('[SILENT]');
        expect(await service.runOnce(since(24 * 60))).toBe('ran-silent');
    });

    it('remembers what it found and what it already sent', async () => {
        await writeHeartbeat('- Check the phone bill.');
        const prompt = (call: number): string => executeTask.mock.calls[call][0];
        executeTask.mockResolvedValueOnce(
            `Here is my result:\n\`\`\`json\n${JSON.stringify({
                status: 'notify',
                headline: 'Acme Phone rejected your payment',
                points: ['The bill is 40 dollars.'],
                action: 'Pay it on their site.',
                note: 'Payment rejected. Told the owner.'
            })}\n\`\`\``
        );
        executeTask.mockResolvedValueOnce('{"status":"silent","note":"Bill is paid."}');
        const service = newService();
        expect(await service.runOnce(clock)).toBe('ran-changed');
        expect(prompt(0)).not.toContain('Alerts you already sent');
        expect(await service.runOnce(since(180))).toBe('ran-silent');
        expect(prompt(1)).toMatch(
            /Alerts you already sent the owner\. Do not send the same news again:\n- [^\n]+: Acme Phone rejected your payment\n/
        );
        expect(prompt(1)).toMatch(/notes from earlier wakes:\n- [^\n]+: Payment rejected\. Told/);
        expect(await newService().runOnce(since(360))).toBe('ran-silent');
        expect(prompt(2)).toContain('Bill is paid.');
        // An old alert is not news to avoid any more.
        await newService().runOnce(since(5 * 24 * 60));
        expect(prompt(3)).not.toContain('Acme Phone rejected');
        expect(withAttentionStore(home, (store) => store.listInbox(clock))).toMatchObject([
            {
                title: 'Acme Phone rejected your payment',
                detail: '- The bill is 40 dollars.\n\n**Next:** Pay it on their site.'
            }
        ]);
    });

    it('asks once more when no tool was used, and never keeps a note about it', async () => {
        await writeHeartbeat('- Check the phone bill.');
        tool = 'discover_extension_tools';
        executeTask.mockResolvedValue('{"status":"silent","note":"Checked, nothing is due."}');
        expect(await newService().runOnce(clock)).toBe('ran-silent');
        expect(executeTask).toHaveBeenCalledTimes(2);
        expect(executeTask.mock.calls[1][0]).toContain('nothing was checked');
        expect(savedState()).toMatchObject({ wakesToday: 1, journal: [] });
        // Nor does it alert about something that it did not look at.
        executeTask.mockResolvedValue(notify('The phone bill was rejected.'));
        expect(await newService().runOnce(since(30))).toBe('ran-silent');
        expect(withAttentionStore(home, (store) => store.listInbox(since(30)))).toEqual([]);
        executeTask.mockResolvedValue('{"status":"silent","note":"Checked, nothing is due."}');
        executeTask.mockClear();
        executeTask.mockImplementationOnce(async () => {
            tool = 'read';
            return '{"status":"silent","note":"I guess it is fine."}';
        });
        expect(await newService().runOnce(since(60))).toBe('ran-silent');
        expect(executeTask).toHaveBeenCalledTimes(2);
        expect(savedState()).toMatchObject({ journal: [{ note: 'Checked, nothing is due.' }] });
    });

    it('may tell news again that never went out', async () => {
        await writeHeartbeat('- Check the phone bill.');
        executeTask.mockResolvedValueOnce(notify('The phone bill was rejected.'));
        await newService().runOnce(clock);
        withAttentionStore(home, (store) =>
            store.suppressDelivery(store.dueDeliveries(clock)[0].id, 'Notice expired')
        );
        await newService().runOnce(since(60));
        expect(executeTask.mock.calls[1][0]).not.toContain('Alerts you already sent');
    });

    it('starts from the state of 1.68, which kept a marker and Dream dates', async () => {
        await writeHeartbeat('- Review.');
        withAttentionStore(home, (store) =>
            store.transaction(() =>
                store.setState('pulse', {
                    tickCount: 7,
                    lastMarker: 'Checked.',
                    lastDreamDay: '2026-09-07',
                    wakesToday: 1,
                    day: '2026-09-08',
                    errorStreak: 0
                })
            )
        );
        expect(await newService().runOnce(clock)).toBe('ran-silent');
        expect(savedState()).toMatchObject({ tickCount: 8, journal: [] });
    });

    it('does not issue a decision if prior state cannot be read', async () => {
        await writeHeartbeat('- Review.');
        await fs.mkdir(path.join(home, 'data'), { recursive: true });
        await fs.writeFile(path.join(home, 'data', 'pulse.json'), 'invalid');
        expect(await newService().runOnce(clock)).toBe('error');
        expect(executeTask).not.toHaveBeenCalled();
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
    });
});

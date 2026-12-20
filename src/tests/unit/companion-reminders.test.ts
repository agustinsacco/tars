import { describe, it, expect, vi } from 'vitest';
import { directReminder } from '../../companion/reminders.js';

const now = new Date(2026, 3, 14, 8, 15);
const call = { title: 'Supplier call', start: new Date(2026, 3, 14, 10) };
function setup(events = [call]) {
    const controller = new AbortController();
    const actions = { events: vi.fn(async () => events), schedule: vi.fn(async () => {}) };
    return {
        controller,
        actions,
        run: (text: string) => directReminder(text, actions, controller.signal, now)
    };
}
describe('reminders from direct speech', () => {
    it('sets a deterministic pre-call reminder and reports the committed time', async () => {
        const { run, actions } = setup();
        expect(await run('Remind me ten minutes before my call.')).toMatch(
            /Reminder set for .*9:50/
        );
        expect(actions.schedule).toHaveBeenCalledExactlyOnceWith(
            {
                title: 'Supplier call in ten minutes',
                prompt: 'Supplier call in ten minutes',
                mode: 'notify',
                kind: 'reminder',
                schedule: new Date(2026, 3, 14, 9, 50).toISOString()
            },
            expect.any(AbortSignal)
        );
    });
    it.each([
        'Please remind me in 5 minutes to stretch.',
        'TARS, remind me to stretch in five minutes.'
    ])('accepts %s', async (text) => {
        const { run, actions } = setup();
        await run(text);
        expect(actions.schedule).toHaveBeenCalledWith(
            expect.objectContaining({
                title: 'stretch',
                schedule: new Date(2026, 3, 14, 8, 20).toISOString()
            }),
            expect.any(AbortSignal)
        );
        expect(actions.events).not.toHaveBeenCalled();
    });
    it.each([
        'Remind me to send this tomorrow',
        'Remind me ten minutes before my call',
        'Remind me every day at 10',
        'Remind me to stretch at 5 or 6',
        'Remind me to go at 10 if it rains',
        'Remind me at noon',
        'Summarize: remind me at noon to send mail'
    ])('does not guess or follow embedded requests: %s', async (text) => {
        const { run, actions } = setup([call, call]);
        await run(text);
        expect(actions.schedule).not.toHaveBeenCalled();
    });
    it('rejects a stale generation after calendar read', async () => {
        const { run, actions, controller } = setup();
        actions.events.mockImplementationOnce(async () => {
            controller.abort();
            return [call];
        });
        await expect(run('Remind me ten minutes before my call')).rejects.toThrow();
        expect(actions.schedule).not.toHaveBeenCalled();
    });
    it('cannot confirm a failed write', async () => {
        const { run, actions } = setup();
        actions.schedule.mockRejectedValueOnce(new Error('write failed'));
        await expect(run('Remind me to walk in 10 minutes')).rejects.toThrow('write failed');
    });
});

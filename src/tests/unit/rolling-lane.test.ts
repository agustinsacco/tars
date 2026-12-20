import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as EngineModule from '../../realtime/engine.js';
import { RollingLane } from '../../realtime/rolling-lane.js';

const mock = vi.hoisted(() => ({
    begin: vi.fn(),
    close: vi.fn(),
    step: vi.fn()
}));
vi.mock('../../realtime/engine.js', async (importOriginal) => ({
    ...(await importOriginal<typeof EngineModule>()),
    EngineLane: class {
        start = mock.begin;
        step = mock.step;
        close = mock.close;
    }
}));
const options = {
    card: 'Speaking style: warm',
    transcript: '',
    maxMinutes: 30,
    sessionId: 'initial'
};
const pcm = Buffer.alloc(6400);
beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    mock.step.mockResolvedValue({ text: 'temporary', ms: 1 });
});
afterEach(() => {
    vi.useRealTimers();
});

test('an hour of virtual duplex keeps frame order and never includes past speech in renewed cards', async () => {
    const lane = new RollingLane('/test');
    await lane.start(options, new AbortController().signal);
    let renewed = 0;
    let seqInEngine = 0;
    for (let seq = 0; seq < 60 * 450; seq++) {
        const reply = await lane.step(seq, pcm, 1000);
        if (reply.renewed) {
            renewed++;
            seqInEngine = 0;
        }
        expect(mock.step.mock.lastCall![0]).toBe(seqInEngine++);
    }
    expect(renewed).toBe(2);
    expect(mock.begin).toHaveBeenCalledTimes(3);
    for (const [opts] of mock.begin.mock.calls.slice(1)) {
        expect(opts.sessionId).not.toBe('initial');
        expect(opts).toEqual({ ...options, sessionId: expect.any(String) });
    }
    lane.close();
    expect(mock.close).toHaveBeenCalledTimes(3);
});

test('avoids splitting speech, honors wall time, and cannot restart after revocation', async () => {
    const lane = new RollingLane('/test'),
        control = new AbortController();
    await lane.start(options, control.signal);
    vi.advanceTimersByTime(22 * 60000);
    await lane.step(0, Buffer.alloc(6400, 127), 1000);
    expect(mock.begin).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2 * 60000);
    mock.begin.mockImplementationOnce(() => control.abort());
    await expect(lane.step(1, pcm, 1000)).rejects.toMatchObject({ kind: 'closed' });
    expect(mock.step).toHaveBeenCalledTimes(1);
    lane.close();
});

test('never replays the packet on a failed model transition', async () => {
    const lane = new RollingLane('/test');
    await lane.start(options, new AbortController().signal);
    vi.advanceTimersByTime(24 * 60000);
    mock.begin.mockRejectedValueOnce(Error('not ready'));
    await expect(lane.step(0, pcm, 1000)).rejects.toMatchObject({ kind: 'failure' });
    expect(mock.step).not.toHaveBeenCalled();
    expect(mock.close).toHaveBeenCalledTimes(2);
});

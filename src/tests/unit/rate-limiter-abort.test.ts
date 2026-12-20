import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalRateLimiter } from '../../supervisor/rate-limiter.js';

describe('LocalRateLimiter cancellation', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('rejects an aborted wait without reserving capacity and releases later callers', async () => {
        // ARRANGE: the only request slot is taken
        const limiter = new LocalRateLimiter(1, 1000);
        await limiter.acquire(10);
        const controller = new AbortController();
        const reason = new Error('cancelled');

        // ACT
        const waiting = limiter.acquire(10, undefined, controller.signal);
        const next = limiter.acquire(10);
        await vi.advanceTimersByTimeAsync(1_000);
        controller.abort(reason);

        // ASSERT
        await expect(waiting).rejects.toBe(reason);
        await vi.advanceTimersByTimeAsync(60_000);
        await expect(next).resolves.toBeUndefined();
        expect(limiter.checkWaitTime(10)).toBeGreaterThan(0);
    });

    it('rejects immediately when the signal is already aborted', async () => {
        const limiter = new LocalRateLimiter(1, 1000);
        const controller = new AbortController();
        controller.abort(new Error('stop'));

        await expect(limiter.acquire(10, undefined, controller.signal)).rejects.toThrow('stop');
        expect(limiter.checkWaitTime(10)).toBe(0);
    });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_POLICY_INTERVAL_MS, BrowserSession } from '../../browser/browser-session.js';
import { type OpenBrowserWindow } from '../../browser/playwright-browser.js';

const target = new URL('https://portal.example.com/private-account');
const approved = new Set([target.origin]);
const hidden = { url: '', title: '' };

function setup(privateDisplay = true) {
    const windows: { options: OpenBrowserWindow; close: ReturnType<typeof vi.fn> }[] = [];
    const readOrigins = vi.fn(async () => approved);
    const open = vi.fn(async (options: OpenBrowserWindow) => {
        const close = vi.fn(async () => {
            options.lost();
        });
        windows.push({ options, close });
        return { close };
    });
    const session = new BrowserSession('/synthetic-home', open, readOrigins, () => privateDisplay);
    return { session, windows, open, readOrigins };
}

afterEach(() => {
    vi.useRealTimers();
});

describe('private browser session transitions', () => {
    it('does not start without approval and exposes only the origin while running', async () => {
        const { session, open } = setup();
        await expect(
            session.start(target, new Set(['https://unrelated.example.com']))
        ).rejects.toThrow('not operator-approved');
        expect(open).not.toHaveBeenCalled();
        expect(await session.start(target, approved)).toEqual({
            state: 'running',
            url: target.origin,
            title: target.hostname
        });
        await expect(session.start(target, approved)).rejects.toThrow(
            'Stop the current browser session'
        );
        await expect(session.resume()).rejects.toThrow('No browser session is paused');
        expect(await session.stop()).toEqual({ state: 'stopped', ...hidden });
    });

    it('releases the previous writer before opening local takeover, redacts it, and resumes only the original target', async () => {
        const { session, windows, open } = setup();
        await session.start(target, approved);
        expect(windows[0].options.privateTakeover).toBe(false);
        expect(await session.pause()).toEqual({ state: 'paused', ...hidden });
        expect(session.status()).toEqual({ state: 'paused', ...hidden });
        expect(windows[0].options.signal.aborted).toBe(true);
        expect(windows[0].close.mock.invocationCallOrder[0]).toBeLessThan(
            open.mock.invocationCallOrder[1]
        );
        expect(windows[1].options.privateTakeover).toBe(true);
        expect(await session.pause()).toEqual({ state: 'paused', ...hidden });
        windows[0].options.blocked();
        windows[0].options.lost();
        expect(session.status().state).toBe('paused');
        expect((await session.resume()).state).toBe('running');
        expect(windows[1].options.signal.aborted).toBe(true);
        expect(windows[1].close.mock.invocationCallOrder[0]).toBeLessThan(
            open.mock.invocationCallOrder[2]
        );
        expect(windows[2].options.target.href).toBe(target.href);
        expect(windows[2].options.privateTakeover).toBe(false);
        await session.stop();
        expect(windows.every(({ close }) => close.mock.calls.length === 1)).toBe(true);
    });

    it('does not switch to a remote display or claim takeover without a local display', async () => {
        const { session, open } = setup(false);
        await session.start(target, approved);
        await expect(session.pause()).rejects.toThrow('local display');
        expect(session.status().state).toBe('running');
        expect(open).toHaveBeenCalledTimes(1);
        await session.stop();
    });

    it('revokes the active writer on a scope violation without opening a new window', async () => {
        const { session, windows, open } = setup();
        await session.start(target, approved);
        windows[0].options.blocked();
        expect(windows[0].options.signal.aborted).toBe(true);
        await vi.waitFor(() => expect(session.status()).toEqual({ state: 'blocked', ...hidden }));
        expect(open).toHaveBeenCalledTimes(1);
        expect((await session.resume()).state).toBe('running');
        windows[1].options.lost();
        await vi.waitFor(() => expect(session.status().state).toBe('stopped'));
    });

    it('does not resurrect a browser that finishes opening after a concurrent stop', async () => {
        let opening!: () => void;
        const started = new Promise<void>((resolve) => {
            opening = resolve;
        });
        let finishOpen!: (value: { close: () => Promise<void> }) => void;
        const close = vi.fn(async () => undefined);
        const open = vi.fn(
            (_options: OpenBrowserWindow) =>
                new Promise<{ close: () => Promise<void> }>((resolve) => {
                    finishOpen = resolve;
                    opening();
                })
        );
        const session = new BrowserSession(
            '/synthetic-home',
            open,
            async () => approved,
            () => true
        );
        const start = session.start(target, approved);
        await started;
        const stop = session.stop();
        expect(open.mock.calls[0][0].signal.aborted).toBe(true);
        expect(session.status()).toEqual({ state: 'stopping', ...hidden });
        finishOpen({ close });
        expect(await stop).toEqual({ state: 'stopped', ...hidden });
        expect(await start).toEqual({ state: 'stopped', ...hidden });
        expect(close).toHaveBeenCalledTimes(1);
    });

    it('ends private takeover when its lease expires without automatically resuming', async () => {
        vi.useFakeTimers();
        const { session, windows, open } = setup();
        await session.start(target, approved);
        await session.pause();
        await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
        expect(session.status().state).toBe('paused');
        await vi.advanceTimersByTimeAsync(1);
        expect(session.status()).toEqual({ state: 'stopped', ...hidden });
        expect(windows[1].close).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])(
        'stops on operator approval removal or invalid policy (%s)',
        async (invalid) => {
            vi.useFakeTimers();
            const { session, windows, readOrigins } = setup();
            await session.start(target, approved);
            await session.pause();
            if (invalid) readOrigins.mockRejectedValue(new Error('SYNTHETIC-SECRET'));
            else readOrigins.mockResolvedValue(new Set());
            await vi.advanceTimersByTimeAsync(BROWSER_POLICY_INTERVAL_MS);
            expect(session.status()).toEqual({ state: 'stopped', ...hidden });
            expect(windows[1].close).toHaveBeenCalledTimes(1);
        }
    );

    it('reports safe unavailable status on browser setup failure', async () => {
        const { session, open } = setup();
        open.mockRejectedValueOnce(new Error('SYNTHETIC-SECRET'));
        expect(await session.start(target, approved)).toEqual({ state: 'unavailable', ...hidden });
    });
});

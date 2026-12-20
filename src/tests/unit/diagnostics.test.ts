import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { Diagnostics, readDiagnostics } from '../../gateway/diagnostics.js';
import { GatewayStore, gatewayDatabasePath } from '../../gateway/gateway-store.js';
import { GatewayTurns } from '../../gateway/gateway-turns.js';

let home: string;
beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'tars-traces-'));
});
afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

describe('Companion diagnostics', () => {
    it('correlates only approved numeric samples on the originating device', () => {
        const log = new Diagnostics(home);
        const id = randomUUID();
        const turnId = randomUUID();
        try {
            log.record('phone', id, 'engine', 'start');
            log.record('phone', id, 'engine', 'frame', { ms: 78.2, seq: 0 });
            log.handle('phone', 'POST', { id, event: 'delegate', turnId });
            log.handle('phone', 'POST', { id, event: 'quality', rating: 4 });
            expect(() =>
                log.handle('laptop', 'POST', { id, event: 'quality', rating: 1 })
            ).toThrow();
            expect(() =>
                log.handle('phone', 'POST', { id, event: 'playback', caption: 'leak' })
            ).toThrow();
            expect(log.handle('laptop', 'GET', undefined)).toEqual({ events: [] });
            expect(readDiagnostics(home, turnId)).toMatchObject([{ event: 'delegate', id }]);
            expect(readDiagnostics(home, id)).toMatchObject([
                { rating: 4 },
                { event: 'delegate' },
                { ms: 78, seq: 0 },
                { event: 'start' }
            ]);
            expect(statSync(join(home, 'data/gateway/diagnostics.sqlite')).mode & 0o777).toBe(
                0o600
            );
        } finally {
            log.close();
        }
    });
    it('keeps private turns and arbitrary strings out of all event fields', async () => {
        const store = new GatewayStore(gatewayDatabasePath(home));
        const log = new Diagnostics(home);
        const start = store.startPairing(store.createInvite().code, 'Personal')!;
        store.decidePairing(start.id, 'approve');
        const claim = store.claimPairing(start.id, start.secret);
        if (claim.kind !== 'issued') throw Error('Pairing failed');
        const turns = new GatewayTurns(
            store,
            async (_, __, privateMode, _effect, _voice, live) => {
                expect(!!live?.trace).toBe(!privateMode);
                live?.trace?.('tool_start', 'leak');
                live?.trace?.('tool_end', 'search_memory');
                live?.complete?.({
                    mode: 'text',
                    elapsedMs: 100,
                    toolCalls: 1,
                    cachedTokens: 500,
                    inputTokens: 520,
                    outputTokens: 4
                });
                return 'leak';
            },
            { diagnostics: log }
        );
        try {
            for (const isPrivate of [true, false]) {
                const id = isPrivate ? randomUUID() : 'leak_123456789';
                turns.submit(claim.deviceId, { id, text: 'leak', private: isPrivate });
                await vi.waitFor(() => expect(turns.view(claim.deviceId, id).state).toBe('done'));
                if (isPrivate) expect(readDiagnostics(home)).toEqual([]);
            }
            const rows = readDiagnostics(home);
            expect(rows).toMatchObject([
                { event: 'done' },
                { cachedTokens: 500 },
                { tool: 'search_memory' },
                { tool: null },
                { event: 'running' },
                { event: 'queued' }
            ]);
            expect(JSON.stringify(rows)).not.toContain('leak');
        } finally {
            await turns.stop();
            store.close();
            log.close();
        }
    });
    it('does not follow a symlink or fail the actual conversation on logging failure', () => {
        const warn = vi.fn();
        mkdirSync(join(home, 'data/gateway'), { recursive: true });
        writeFileSync(join(home, 'other'), 'protected');
        symlinkSync(join(home, 'other'), join(home, 'data/gateway/diagnostics.sqlite'));
        const log = new Diagnostics(home, warn);
        log.record('phone', randomUUID(), 'gateway', 'done');
        expect(warn).toHaveBeenCalledOnce();
        expect(() => log.handle('phone', 'GET', undefined)).toThrow();
        log.close();
    });
});

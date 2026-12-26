import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { closeMemoryLedgers, handleMemory, memoryErrorStatus } from '../../memory/ledger.js';

const directories: string[] = [];

function createHome(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-ledger-http-'));
    directories.push(home);
    return home;
}

async function statusOf(promise: Promise<unknown>): Promise<number> {
    try {
        await promise;
    } catch (error) {
        expect(error).toBeInstanceOf(Error);
        return memoryErrorStatus(error);
    }
    return 200;
}

afterEach(() => {
    closeMemoryLedgers();
    for (const directory of directories.splice(0))
        fs.rmSync(directory, { recursive: true, force: true });
});

describe('POST /v2/memory/:id/undo', () => {
    it('takes back exactly the save it was offered for', async () => {
        const home = createHome();
        const { id } = (await handleMemory(home, 'POST', '/v2/memory', {
            kind: 'fact',
            value: 'Has a red bike'
        })) as { id: string };
        const undo = (body: unknown, method = 'POST') =>
            handleMemory(home, method, `/v2/memory/${id}/undo`, body);
        expect(await statusOf(undo({}))).toBe(400);
        expect(await statusOf(undo({ revision: 1 }, 'GET'))).toBe(400);
        expect(await statusOf(undo({ revision: 2 }))).toBe(409);
        expect(await undo({ revision: 1 })).toEqual({ id, undone: true });
        expect(await handleMemory(home, 'GET', '/v2/memory', undefined)).toEqual({ memories: [] });
        expect(await statusOf(undo({ revision: 1 }))).toBe(404);
        expect(await statusOf(handleMemory(home, 'POST', `/v2/memory/${id}/redo`, {}))).toBe(404);
    });
});

describe('handleMemory', () => {
    it('serves the /v2/memory contract end to end', async () => {
        // ARRANGE
        const home = createHome();

        // ACT
        const empty = await handleMemory(home, 'GET', '/v2/memory', undefined);
        const created = await handleMemory(home, 'POST', '/v2/memory', {
            kind: 'preference',
            value: 'Reports in CAD',
            scope: 'personal'
        });
        const id = (created as { id: string }).id;
        const patched = await handleMemory(home, 'PATCH', `/v2/memory/${id}`, {
            value: 'Reports in USD',
            revision: 1
        });
        const versions = await handleMemory(home, 'GET', `/v2/memory/${id}`, undefined);
        const listed = await handleMemory(home, 'GET', '/v2/memory', undefined);
        const deleted = await handleMemory(home, 'DELETE', `/v2/memory/${id}`, { revision: 2 });
        const afterDelete = await handleMemory(home, 'GET', '/v2/memory', undefined);

        // ASSERT
        expect(empty).toEqual({ memories: [] });
        expect(created).toEqual({
            id,
            kind: 'preference',
            value: 'Reports in CAD',
            scope: 'personal',
            source: 'owner',
            revision: 1
        });
        expect(patched).toMatchObject({ id, value: 'Reports in USD', revision: 2 });
        expect(versions).toEqual({
            versions: [
                { value: 'Reports in USD', revision: 2, source: 'owner' },
                { value: 'Reports in CAD', revision: 1, source: 'owner' }
            ]
        });
        expect(listed).toEqual({ memories: [patched] });
        expect(deleted).toEqual({ id, forgotten: true });
        expect(afterDelete).toEqual({ memories: [] });
        expect(await statusOf(handleMemory(home, 'GET', `/v2/memory/${id}`, undefined))).toBe(404);
    });

    it('maps invalid requests, stale revisions and unknown routes to errors', async () => {
        const home = createHome();
        const created = (await handleMemory(home, 'POST', '/v2/memory', {
            kind: 'fact',
            value: 'Bike is blue'
        })) as { id: string; scope: string };

        expect(created.scope).toBe('personal');
        expect(
            await statusOf(handleMemory(home, 'POST', '/v2/memory', { kind: 'mood', value: 'x' }))
        ).toBe(400);
        expect(
            await statusOf(
                handleMemory(home, 'POST', '/v2/memory', {
                    kind: 'fact',
                    value: 'x',
                    scope: 'Work'
                })
            )
        ).toBe(400);
        expect(
            await statusOf(
                handleMemory(home, 'PATCH', `/v2/memory/${created.id}`, {
                    value: 'Red',
                    revision: 7
                })
            )
        ).toBe(409);
        expect(
            await statusOf(handleMemory(home, 'DELETE', `/v2/memory/${created.id}`, undefined))
        ).toBe(400);
        expect(await statusOf(handleMemory(home, 'GET', '/v2/memory/../settings', undefined))).toBe(
            404
        );
        expect(await statusOf(handleMemory(home, 'GET', '/v2/memory/%E0%A4%A', undefined))).toBe(
            404
        );
        expect(await statusOf(handleMemory(home, 'PUT', '/v2/memory', {}))).toBe(400);
        expect(memoryErrorStatus(new Error('boom'))).toBe(500);
    });
});

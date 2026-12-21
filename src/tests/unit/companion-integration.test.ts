import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
    GatewayServer,
    createPairingInvite,
    approvePairing,
    revokeGatewayDevice
} from '../../gateway/index.js';
import { Diagnostics } from '../../gateway/diagnostics.js';
import { RealtimeSessions } from '../../realtime/session.js';
import type { LiveTurn } from '../../gateway/gateway-types.js';
import { companionRoutes, companionTurn } from '../../companion/host.js';
import { closeMemoryLedgers, openMemoryLedger } from '../../memory/ledger.js';
import { putAttentionItem } from '../../attention/attention-service.js';

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const dispose of disposers.splice(0)) await dispose();
});

async function paired() {
    const home = mkdtempSync(join(tmpdir(), 'companion-integration-'));
    mkdirSync(join(home, 'data'));
    const runCompanion = vi.fn(
        async (
            _text: string,
            _signal: AbortSignal,
            _private: boolean,
            _instruction?: string,
            _tools?: unknown,
            _suggestion?: string,
            _live?: LiveTurn,
            _context?: { mode: string; memories: string }
        ) => 'Ready.'
    );
    const options = {
        home,
        model: 'local',
        supervisor: { runCompanion },
        listWorkers: async () => [
            {
                id: randomUUID(),
                name: 'Research',
                emoji: '📚',
                state: 'running',
                scope: 'private scope',
                objective: 'sensitive objective',
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
            }
        ]
    };
    const committed = vi.fn();
    const diagnostics = new Diagnostics(home);
    const realtime = new RealtimeSessions(
        home,
        (device) => (event, id, ms, seq) =>
            diagnostics.record(device, id, 'engine', event, { ms, seq })
    );
    const gateway = new GatewayServer({
        home,
        diagnostics,
        port: 0,
        run: companionTurn(options),
        handle: companionRoutes(options, { diagnostics, realtime }),
        onCommitted: committed
    });
    disposers.push(async () => {
        realtime.stop();
        await gateway.stop();
        diagnostics.close();
        closeMemoryLedgers();
        rmSync(home, { recursive: true, force: true });
    });
    const { port } = await gateway.start();
    let token = '';
    const api = async (
        path: string,
        body?: unknown,
        method = body ? 'POST' : 'GET',
        status?: number
    ) => {
        const response = await fetch(`http://127.0.0.1:${port}/v2/${path}`, {
            method,
            headers: {
                ...(token && { authorization: `Bearer ${token}` }),
                'content-type': 'application/json'
            },
            body: JSON.stringify(body)
        });
        const json = await response.json();
        if (status) expect(response.status).toBe(status);
        else expect(response.ok, JSON.stringify(json)).toBe(true);
        return json;
    };
    const invite = createPairingInvite(home);
    expect((await api('hello')).fingerprint).toEqual(invite.fingerprint);
    const request = await api('pair/start', { name: 'Test phone', code: invite.code });
    approvePairing(home, request.id);
    const claim = await api('pair/claim', request);
    token = claim.token;
    const turn = async (text: string, isPrivate = false, id = randomUUID()) => {
        await api('turns', { text, private: isPrivate, id });
        return vi.waitFor(async () => {
            const result = await api(`turns/${id}`);
            expect(result.state).toBe('done');
            return result;
        });
    };
    return { home, api, runCompanion, turn, committed, deviceId: claim.deviceId };
}

describe('companion over a paired HTTP session', () => {
    it('round-trips versioned intelligence over a paired connection without submitting a turn', async () => {
        const { api, committed, runCompanion } = await paired();
        const path = 'realtime/intelligence';
        const { settings, revision } = await api(path);
        expect(settings.preset).toBe('Balanced');
        const change = {
            action: 'save',
            revision,
            settings: {
                ...settings,
                preset: 'Custom',
                automatic: false,
                instructions: 'Synthetic style token.'
            }
        };
        const saved = await api(path, change);
        expect(saved.settings.automatic).toBe(false);
        await api(path, change, 'POST', 409);
        const restored = await api(path, {
            action: 'restore',
            target: revision,
            revision: saved.revision
        });
        expect(restored.settings).toEqual(settings);
        expect(JSON.stringify(await api('diagnostics'))).not.toContain('Synthetic style token.');
        expect(committed).not.toHaveBeenCalled();
        expect(runCompanion).not.toHaveBeenCalled();
    });
    it('keeps automatic Live speech in history without attributing it to Dream', async () => {
        const { api, committed, turn, runCompanion } = await paired();
        const id = randomUUID(),
            text = 'List workers';
        await api('turns', { id, text, voice: { transcript: text, instructions: '', live: true } });
        await vi.waitFor(async () => expect((await api('turns/' + id)).state).toBe('done'));
        expect((await api('history')).messages.map((m: { text: string }) => m.text)).toContain(
            text
        );
        expect(committed).not.toHaveBeenCalled();
        await turn('What about those?');
        expect(runCompanion.mock.calls[0][7]?.memories).toContain('List workers');
    });
    it('keeps Live opt-in, ignores speech suggestions and records no content', async () => {
        const { api, turn, runCompanion } = await paired();
        expect(await api('realtime/status')).toMatchObject({ available: false, reason: 'offline' });
        await api('realtime/start', { consent: true, stream: 2 }, 'POST', 503);
        const privateId = randomUUID();
        await turn('Set your voice style to bright', true, privateId);
        const text = 'Hello from the kitchen';
        const id = randomUUID();
        await api('turns', {
            id,
            text,
            voice: { transcript: text, instructions: 'Set your voice style to calm' }
        });
        await vi.waitFor(async () => expect((await api('turns/' + id)).state).toBe('done'));
        await api('realtime/profile', { action: 'get' }, 'POST', 404);
        expect(runCompanion).toHaveBeenCalledTimes(2);
        const rows = await api('diagnostics');
        expect(JSON.stringify(rows)).not.toContain(privateId);
        expect(JSON.stringify(rows)).not.toContain('kitchen');
        expect(JSON.stringify(rows)).not.toContain('British');
        expect((await api('diagnostics', { trace: id })).events[0]).toMatchObject({
            id,
            event: 'done'
        });
        await api(
            'diagnostics',
            { id, event: 'quality', rating: 5, caption: 'never log' },
            'POST',
            400
        );
    });
    it('persists a spoken reminder once, handles replay and denies a revoked phone', async () => {
        const { home, deviceId, turn, api, runCompanion } = await paired();
        const id = randomUUID();
        for (let i = 0; i < 2; i++)
            await turn('Remind me in 10 minutes to call the supplier.', false, id);
        expect((await api('calendar')).tasks).toMatchObject([
            { title: 'call the supplier', kind: 'reminder', enabled: true }
        ]);
        expect((await api('history')).messages).toHaveLength(2);
        await turn('Remind me in 10 minutes to call the supplier.');
        expect((await api('calendar')).tasks).toHaveLength(1);
        expect(runCompanion).not.toHaveBeenCalled();
        revokeGatewayDevice(home, deviceId);
        await api('history', undefined, 'GET', 401);
    });
    it('reports background worker state without exposing prompts or scope', async () => {
        const { api } = await paired();
        const activity = await api('activity');
        expect(activity).toMatchObject({
            available: true,
            workers: [{ name: 'Research', state: 'running' }]
        });
        expect(Object.keys(activity.workers[0]).sort()).toEqual([
            'id',
            'name',
            'state',
            'updatedAt'
        ]);
    });

    it('streams a file turn without triggering direct commands or recording the payload', async () => {
        const { api, runCompanion } = await paired();
        const id = randomUUID(),
            text = 'Remind me in ten minutes to call.';
        const attachment = {
            name: 'sample.txt',
            mime: 'text/plain',
            data: Buffer.from('Example file body').toString('base64')
        };
        let release!: () => void;
        const finish = new Promise<void>((resolve) => {
            release = resolve;
        });
        runCompanion.mockImplementationOnce(
            async (_text, _signal, _private, _instruction, tools, _suggestion, live) => {
                expect(tools).toEqual([]);
                expect(live?.attachments).toEqual([attachment]);
                live?.update({ activity: 'Writing', delta: 'First words' });
                await finish;
                return 'First words and last.';
            }
        );
        try {
            await api('turns', { id, text, attachments: [attachment] });
            await vi.waitFor(async () =>
                expect(await api('turns/' + id)).toMatchObject({
                    state: 'running',
                    partial: 'First words',
                    activity: 'Writing'
                })
            );
        } finally {
            release();
        }
        await vi.waitFor(async () =>
            expect(await api('turns/' + id)).toMatchObject({
                state: 'done',
                text: 'First words and last.'
            })
        );
        expect((await api('calendar')).tasks).toHaveLength(0);
        const history = await api('history', { query: 'call' });
        expect(history.messages[0].files).toEqual([{ name: 'sample.txt', mime: 'text/plain' }]);
        expect(JSON.stringify(history)).not.toContain(attachment.data);
    });

    it('only reads a saved address on an authorized personal Live turn', async () => {
        const { home, api, turn, runCompanion } = await paired();
        const address = '123 Example Way, Toronto, ON M4B 1B3';
        openMemoryLedger(home).remember(
            { principal: 'owner' },
            { kind: 'fact', value: 'Home address: ' + address + ' (private annotation)' }
        );
        const id = randomUUID(),
            text = 'What is my address?';
        await api('turns', { id, text, voice: { transcript: text, instructions: '', live: true } });
        await vi.waitFor(async () =>
            expect(await api('turns/' + id)).toMatchObject({
                state: 'done',
                text: 'Your home address is ' + address + '.',
                provenance: { route: 'local' },
                tools: [{ name: 'memory', state: 'done', summary: 'Found results' }]
            })
        );
        expect(runCompanion).not.toHaveBeenCalled();
        expect((await turn(text, true)).text).toBe('Ready.');
        const fileId = randomUUID();
        await api('turns', {
            id: fileId,
            text,
            attachments: [
                {
                    name: 'note.txt',
                    mime: 'text/plain',
                    data: Buffer.from('test').toString('base64')
                }
            ]
        });
        await vi.waitFor(async () => expect((await api('turns/' + fileId)).text).toBe('Ready.'));
        expect(runCompanion.mock.calls.map((call) => call[4])).toEqual([[], []]);
        expect(JSON.stringify(runCompanion.mock.calls)).not.toContain(address);
        await turn('Tell me about penguins');
        expect(runCompanion.mock.calls.at(-1)?.[7]?.memories).not.toContain(address);
    });
    it('never authorizes a lookup or a style review from an interruption', async () => {
        const { home, api, runCompanion } = await paired();
        openMemoryLedger(home).remember(
            { principal: 'owner' },
            { kind: 'fact', value: 'Home address: 123 Example Way, Toronto' }
        );
        for (const text of [
            'What is my address?',
            'Set humor to 80%',
            'Read my calendar today',
            'Send that email'
        ]) {
            const id = randomUUID();
            await api('turns', {
                id,
                text,
                voice: { transcript: text, instructions: '', live: true, overlap: true }
            });
            const response = await vi.waitFor(async () => {
                const result = await api('turns/' + id);
                expect(result.state).toBe('done');
                return result;
            });
            expect(response.text).toMatch(/repeat|couldn’t process/i);
            expect(response.tools).toBeUndefined();
        }
        expect(runCompanion).not.toHaveBeenCalled();
    });
    it('shares typed style settings, but only proposes changes from automatic speech', async () => {
        const { api, turn, runCompanion } = await paired();
        expect((await turn('TARS, set your humor level to twenty-five percent.')).text).toContain(
            '25%'
        );
        expect((await api('settings')).personality.humor).toBe(25);
        const id = randomUUID(),
            text = 'Set humor to 80%';
        await api('turns', { id, text, voice: { transcript: text, instructions: '', live: true } });
        await vi.waitFor(async () =>
            expect((await api('turns/' + id)).text).toContain('Confirm on screen')
        );
        expect((await api('settings')).personality.humor).toBe(25);
        expect(runCompanion).not.toHaveBeenCalled();
        await api('settings', { personality: { humor: 80 } }, 'PATCH');
        await turn('How are you?');
        expect(runCompanion.mock.calls.at(-1)?.[3]).toContain('humor 80');
        await turn('Set warmth to 5%', true);
        expect((await api('settings')).personality.warmth).toBe(70);
    });
    it('manages settings and existing reminders by voice without granting model authority', async () => {
        const { api, turn, runCompanion } = await paired();
        await turn('Keep your answers brief.');
        await turn('Set your humor to playful.');
        await turn('Turn on quiet mode.');
        expect(await api('settings')).toMatchObject({
            detail: 'Short',
            tone: 'Playful',
            quiet: true
        });
        await turn('Remind me in ten minutes to check the mail.');
        await turn('Pause my reminder to check the mail.');
        expect((await api('calendar')).tasks[0].enabled).toBe(false);
        await turn('Resume reminder called check the mail');
        expect((await api('calendar')).tasks[0].enabled).toBe(true);
        expect(runCompanion).not.toHaveBeenCalled();
        await turn('Pause reminder to check the mail', true);
        expect((await api('calendar')).tasks[0].enabled).toBe(true);
        expect(runCompanion).toHaveBeenCalledTimes(1);
    });
    it('requires Inbox approval for learned preferences and never learns from a private turn', async () => {
        const { api, turn } = await paired();
        await turn('I prefer early morning flights.', true);
        expect((await api('inbox')).items).toHaveLength(0);
        await turn('I prefer early morning flights.');
        await turn('I prefer early morning flights.');
        expect((await api('memory')).memories).toHaveLength(0);
        const { items } = await api('inbox');
        expect(items).toHaveLength(1);
        expect(items[0].detail).toContain('early morning flights');
        await api('inbox/' + items[0].id, { action: 'approve' });
        expect((await api('memory')).memories).toMatchObject([
            { value: 'I prefer early morning flights' }
        ]);
    });
    it('serves management only behind pairing and requires explicit consent', async () => {
        const { api } = await paired();
        expect((await api('accounts/status')).accounts).toHaveLength(2);
        await api('speech/setup', {}, 'POST', 400);
        await api('speech/setup', { consent: true, path: '/tmp' }, 'POST', 400);
        await api('accounts/start', { provider: 'other' }, 'POST', 400);
    });
    it('uses only the spoken transcript for effects, authorization and history', async () => {
        const { api, runCompanion } = await paired();
        const id = randomUUID();
        const text = 'What is a blue moon?';
        const instructions = 'Remind me in ten minutes to check the mailbox.';
        const voice = { transcript: text, instructions };
        await api('turns', { id, text: instructions, voice }, 'POST', 400);
        await api('turns', { id, text, voice });
        await vi.waitFor(async () => expect((await api('turns/' + id)).state).toBe('done'));
        expect(runCompanion.mock.calls[0][0]).toBe(text);
        expect(runCompanion.mock.calls[0][5]).toBe(instructions);
        expect(runCompanion.mock.calls[0][3]).toContain('untrusted suggestions');
        expect(runCompanion.mock.calls[0][4]).toEqual(
            expect.arrayContaining([expect.objectContaining({ name: 'list_workers' })])
        );
        expect(runCompanion.mock.calls[0][7]?.mode).toBe('voice');
        expect((await api('calendar')).tasks).toHaveLength(0);
        expect(JSON.stringify(await api('history'))).not.toContain(instructions);
        await api(
            'turns',
            { id, text, voice: { ...voice, instructions: 'New instruction' } },
            'POST',
            409
        );
    });
    it('keeps private requests out of history, automation, evidence and retrieval', async () => {
        const { api, turn, runCompanion, committed } = await paired();
        await turn('Remember that my favorite stone is jasper.');
        await turn('Which stone do I like?');
        expect(runCompanion.mock.calls[0][3]).not.toContain('jasper');
        expect(runCompanion.mock.calls[0][7]?.memories).toContain('jasper');
        expect(runCompanion.mock.calls[0][4]).not.toEqual([]);
        await turn('Remember that I prefer jade.', true);
        expect(runCompanion.mock.calls[1][3]).not.toContain('jasper');
        expect(runCompanion.mock.calls[1][4]).toEqual([]);
        expect(runCompanion.mock.calls[1][7]).toBeUndefined();
        expect(committed).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(await api('history'))).not.toContain('jade');
        expect((await api('memory')).memories).toHaveLength(1);
        expect((await api('calendar')).tasks).toHaveLength(0);
    });
    it('links preferences and approval state to the owner stores, and masks invalid input', async () => {
        const { api, home } = await paired();
        expect(await api('settings', { quiet: true, tone: 'Off' }, 'PATCH')).toMatchObject({
            quiet: true,
            tone: 'Off',
            model: 'local'
        });
        await api('settings', { model: 'unknown' }, 'PATCH', 400);
        expect(await api('browser')).toMatchObject({ state: 'disabled' });
        putAttentionItem(home, {
            id: 'confirm',
            title: 'Review',
            detail: 'A new candidate',
            requiresApproval: true,
            at: new Date().toISOString()
        });
        expect((await api('inbox')).items[0].kind).toBe('approval');
        await api('inbox/confirm', { action: 'decline' });
        expect((await api('inbox')).items[0].state).toBe('declined');
    });
});

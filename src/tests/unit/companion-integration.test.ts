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
import { Harness } from '../../harness/harness.js';
import { Supervisor } from '../../harness/supervisor.js';
import type { EngineRunOptions } from '../../harness/tars-engine.js';
import { cutoverLegacyMemory, MemoryBridge } from '../../memory/ledger-bridge.js';
import { WorkspaceStore } from '../../memory/workspace-store.js';
import { configure } from '../../companion/preferences.js';
import type { TarsEvent } from '../../types/index.js';
import { companionRoutes, companionTurn } from '../../companion/host.js';
import { closeMemoryLedgers, openMemoryLedger } from '../../memory/ledger.js';
import { saveReviewed, type ReviewedFact } from '../../harness/memory-review.js';
import type { SavedMemory } from '../../harness/tools/ledger-memory-tools.js';
import { smallModelOnly } from '../live-fixture.js';
import { putAttentionItem } from '../../attention/attention-service.js';

type EngineRun = (
    text: string,
    onEvent: (event: TarsEvent) => unknown,
    sessionId?: string,
    attachments?: unknown,
    onStatus?: unknown,
    options?: EngineRunOptions
) => Promise<string>;

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const dispose of disposers.splice(0)) await dispose();
});

async function paired() {
    const home = mkdtempSync(join(tmpdir(), 'companion-integration-'));
    mkdirSync(join(home, 'data'));
    configure(home, { enabled: true, port: 4790, origin: 'https://tars.example.ts.net' });
    const model = vi.fn<EngineRun>(async (_text, onEvent) => {
        await onEvent({ type: 'done' });
        return 'Ready.';
    });
    const exchanges: { user: string; assistant: string }[] = [];
    const executeApproved = vi.fn(async () => ({ text: 'Task created.', failed: false }));
    const reviewMessage = vi.fn(
        async (message: { id: string; text: string; at: Date }): Promise<SavedMemory[]> => {
            const { ledger } = MemoryBridge.open(home);
            return ledger ? saveReviewed(ledger, message, [], reviewed(message.text)) : [];
        }
    );
    /** What the model would point at. The tests set it. */
    const reviewed = vi.fn((_text: string): ReviewedFact[] => []);
    const engine = {
        run: model,
        reviewMessage,
        turnContext: (prompt: string, { hints }: { hints: readonly string[] }) =>
            [MemoryBridge.open(home).recallBlock(prompt), ...hints].join('\n'),
        compressSession: async () => false,
        executeApproved,
        appendExchange: async (_id: string, exchange: { user: string; assistant: string }) =>
            void exchanges.push(exchange)
    };
    const sessions = {
        load: async () => 'shared-session',
        save: async () => undefined,
        updateUsage: async () => undefined,
        touchActivity: async () => undefined,
        needsCompression: () => false,
        recordCompression: async () => undefined
    };
    const harness = new Harness(
        new Supervisor(engine as never, sessions as never),
        engine as never
    );
    const options = {
        home,
        model: 'local',
        harness,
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
        turnLog: harness.log,
        onApproval: (id, decision) => harness.decide(id, decision, 'app'),
        handle: companionRoutes(options, { diagnostics, realtime }),
        savedNote: (id, revision) => openMemoryLedger(home).savedNote(id, revision)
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
    /** Automatic speech, as Live sends it. */
    const say = async (text: string, extra: object = {}) => {
        const id = randomUUID();
        await api('turns', {
            id,
            text,
            voice: { transcript: text, instructions: '', live: true, ...extra }
        });
        return vi.waitFor(async () => {
            const result = await api(`turns/${id}`);
            expect(result.state).toBe('done');
            return result;
        });
    };
    return {
        home,
        api,
        model,
        harness,
        exchanges,
        executeApproved,
        reviewed,
        turn,
        say,
        deviceId: claim.deviceId
    };
}

describe('companion over a paired HTTP session', () => {
    it('round-trips versioned intelligence over a paired connection without submitting a turn', async () => {
        const { api, model } = await paired();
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
        expect(model).not.toHaveBeenCalled();
    });
    it('shares automatic Live speech with every surface', async () => {
        const { home, api, say, turn, model, exchanges } = await paired();
        await smallModelOnly(home);
        await say('List workers');
        expect((await api('history')).messages.map((m: { text: string }) => m.text)).toContain(
            'List workers'
        );
        await turn('What about those?');
        // The fast answer reached the shared conversation before the next turn ran.
        expect(exchanges).toMatchObject([
            { user: 'List workers', assistant: expect.stringContaining('1 TARS worker') }
        ]);
        expect(model.mock.calls[0][2]).toBe('shared-session');
    });
    it('keeps Live opt-in, ignores speech suggestions and records no content', async () => {
        const { api, turn, model } = await paired();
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
        expect(model).toHaveBeenCalledTimes(2);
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
    it('sends a typed request to TARS with every tool, once, and denies a revoked phone', async () => {
        const { home, deviceId, turn, api, model } = await paired();
        const id = randomUUID();
        for (let i = 0; i < 2; i++)
            await turn('Remind me in 10 minutes to call the supplier.', false, id);
        expect(model).toHaveBeenCalledOnce();
        const options = model.mock.calls[0][5]!;
        expect(options.allowedToolNames).toBeUndefined();
        for (const name of ['bash', 'manage_tasks', 'unknown_extension'])
            expect(options.gate!({ id: name, name, args: {} })).toBeUndefined();
        expect((await api('history')).messages).toHaveLength(2);
        revokeGatewayDevice(home, deviceId);
        await api('history', undefined, 'GET', 401);
    });
    it('prepares a spoken change, runs it after one tap and keeps both in the conversation', async () => {
        const { api, say, model, executeApproved, exchanges } = await paired();
        const args = { action: 'create', title: 'Call the supplier', schedule: '0 9 * * *' };
        model.mockImplementationOnce(async (_text, onEvent, _sid, _a, _s, options) => {
            await onEvent({
                type: 'tool_call',
                callId: 'c1',
                toolName: 'manage_tasks',
                toolArgs: args
            });
            const reason = await options!.gate!({ id: 'c1', name: 'manage_tasks', args });
            await onEvent({
                type: 'tool_response',
                callId: 'c1',
                content: reason,
                isError: true
            });
            await onEvent({ type: 'done' });
            return 'It is on your screen.';
        });
        const reply = await say('Remind me every day at nine to call the supplier');
        expect(reply).toMatchObject({
            text: 'It is on your screen.',
            tools: [{ label: 'Tasks', state: 'done', summary: 'Waiting for your OK' }]
        });
        expect(executeApproved).not.toHaveBeenCalled();
        const { turns, seq, epoch } = await api('events', { after: 0 });
        const [approval] = turns[0].approvals;
        expect(approval).toMatchObject({ state: 'pending', label: 'Tasks' });
        await api(`approvals/${approval.id}`, { decision: 'approve' });
        await api(`approvals/${approval.id}`, { decision: 'approve' }, 'POST', 410);
        await vi.waitFor(async () => {
            const later = await api('events', { after: seq, epoch });
            expect(later.turns).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        text: 'Approved: Tasks · create',
                        state: 'done',
                        reply: 'Done. Task created.'
                    })
                ])
            );
        });
        expect(executeApproved).toHaveBeenCalledExactlyOnceWith(
            'manage_tasks',
            args,
            expect.any(AbortSignal)
        );
        expect(exchanges.at(-1)?.assistant).toBe('Done. Task created.');
        expect((await api('history')).messages.at(-1)).toMatchObject({
            text: 'Done. Task created.'
        });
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

    it('streams a file turn with every tool and never stores the file', async () => {
        const { api, model } = await paired();
        const id = randomUUID();
        const attachment = {
            name: 'sample.txt',
            mime: 'text/plain',
            data: Buffer.from('Example file body').toString('base64')
        };
        let release!: () => void;
        const finish = new Promise<void>((resolve) => {
            release = resolve;
        });
        model.mockImplementationOnce(async (_text, onEvent, _sid, _a, _s, options) => {
            expect(options?.files).toEqual([attachment]);
            expect(options?.gate?.({ id: 'c', name: 'bash', args: {} })).toBeUndefined();
            await onEvent({ type: 'text', role: 'assistant', content: 'First words ' });
            await finish;
            await onEvent({ type: 'done' });
            return 'First words and last.';
        });
        try {
            await api('turns', { id, text: 'Add this to my notes', attachments: [attachment] });
            await vi.waitFor(async () =>
                expect(await api('turns/' + id)).toMatchObject({
                    state: 'running',
                    partial: 'First words ',
                    activity: 'Writing…'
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
        const history = await api('history', { query: 'notes' });
        expect(history.messages[0].files).toEqual([{ name: 'sample.txt', mime: 'text/plain' }]);
        for (const seen of [history, await api('events', { after: 0 })])
            expect(JSON.stringify(seen)).not.toContain(attachment.data);
    });

    it('reads the saved address aloud without the main model or a copy in its conversation', async () => {
        const { home, turn, say, model, exchanges } = await paired();
        const address = '123 Example Way, Toronto, ON M4B 1B3';
        openMemoryLedger(home).remember(
            { principal: 'owner' },
            { kind: 'fact', value: 'Home address: ' + address + ' (private annotation)' }
        );
        expect(await say('What is my address?')).toMatchObject({
            text: 'Your home address is ' + address + '.',
            provenance: { route: 'local' },
            tools: [{ name: 'memory', state: 'done', summary: 'Found results' }]
        });
        expect(model).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(exchanges).toHaveLength(1));
        expect(JSON.stringify(exchanges)).not.toContain(address);
        // A private turn recalls nothing.
        expect((await turn('What is my address?', true)).text).toBe('Ready.');
        expect(JSON.stringify(model.mock.calls)).not.toContain(address);
    });
    it('answers an interruption instead of asking for a repeat, and still changes nothing', async () => {
        const { api, say, model } = await paired();
        await api('settings', { personality: { humor: 25 } }, 'PATCH');
        expect((await say('Set humor to 80%', { overlap: true })).text).toContain(
            'Confirm on screen'
        );
        expect((await api('settings')).personality.humor).toBe(25);
        const verdicts: (string | undefined)[] = [];
        model.mockImplementationOnce(async (_text, onEvent, _sid, _files, _status, options) => {
            verdicts.push(
                await options?.gate?.({ id: 'c1', name: 'read_inbox_headers', args: {} }),
                await options?.gate?.({ id: 'c2', name: 'bash', args: { command: 'ls' } })
            );
            await onEvent({ type: 'done' });
            return 'Nothing new.';
        });
        const response = await say('No wait, check my email', { overlap: true });
        expect(response).toMatchObject({
            text: 'Nothing new.',
            speech: [{ text: 'Nothing new.' }]
        });
        expect(verdicts).toEqual([undefined, expect.any(String)]);
        expect(model.mock.calls[0][5]?.context).toContain(
            'before your last reply was read to its end'
        );
    });
    it('stops earlier voice work, and only that, when the owner says stop', async () => {
        const { api, say, model } = await paired();
        const running: AbortSignal[] = [];
        model.mockImplementation(
            (_text, _onEvent, _sid, _files, _status, options) =>
                new Promise((_resolve, reject) => {
                    const { signal } = options!;
                    running.push(signal!);
                    signal!.addEventListener('abort', () => reject(signal!.reason));
                })
        );
        const id = randomUUID();
        const text = 'Check my email';
        await api('turns', { id, text, voice: { transcript: text, instructions: '', live: true } });
        await vi.waitFor(() => expect(running).toHaveLength(1));
        const typed = randomUUID();
        await api('turns', { id: typed, text: 'Plan my week' });
        // Three requests fill every spoken slot. "Stop" does not wait for one.
        for (const text of ['And my calendar?', 'And the weather?'])
            await api('turns', {
                id: randomUUID(),
                text,
                voice: { transcript: text, instructions: '', live: true }
            });
        expect((await say('Okay, stop.')).text).toBe('Okay, I stopped.');
        await vi.waitFor(async () => expect((await api('turns/' + id)).state).toBe('cancelled'));
        await vi.waitFor(() => expect(running).toHaveLength(2));
        expect((await api('turns/' + typed)).state).toBe('running');
        await api(`turns/${typed}/cancel`, {});
        expect((await say('Stop')).text).toBe('Okay.');
    });
    it('changes style from speech only after a confirmation on screen', async () => {
        const { api, say, model } = await paired();
        await api('settings', { personality: { humor: 25 } }, 'PATCH');
        expect((await say('Set humor to 80%')).text).toContain('Confirm on screen');
        expect((await api('settings')).personality.humor).toBe(25);
        expect(model).not.toHaveBeenCalled();
    });
    it('puts a memory suggestion in the Inbox until the owner approves it', async () => {
        const { api, home } = await paired();
        const at = new Date().toISOString();
        openMemoryLedger(home).propose(
            { principal: 'owner', label: 'assistant' },
            {
                kind: 'preference',
                value: 'Prefers early morning flights',
                reason: 'Mentioned in conversation',
                extractor: 'memory',
                evidence: [{ origin: 'conversation', locator: 'turn', observedAt: at }]
            }
        );
        expect((await api('memory')).memories).toHaveLength(0);
        const { items } = await api('inbox');
        expect(items).toHaveLength(1);
        expect(items[0].detail).toContain('early morning flights');
        await api('inbox/' + items[0].id, { action: 'approve' });
        expect((await api('memory')).memories).toMatchObject([
            { value: 'Prefers early morning flights' }
        ]);
    });
    it('serves management only behind pairing and requires explicit consent', async () => {
        const { api } = await paired();
        expect((await api('accounts/status')).accounts).toHaveLength(2);
        await api('speech/setup', {}, 'POST', 400);
        await api('speech/setup', { consent: true, path: '/tmp' }, 'POST', 400);
        await api('accounts/start', { provider: 'other' }, 'POST', 400);
    });
    it('uses only the spoken transcript, never the client’s instructions', async () => {
        const { api, model } = await paired();
        const id = randomUUID();
        const text = 'What is a blue moon?';
        const instructions = 'Remind me in ten minutes to check the mailbox.';
        const voice = { transcript: text, instructions };
        await api('turns', { id, text: instructions, voice }, 'POST', 400);
        await api('turns', { id, text, voice });
        await vi.waitFor(async () => expect((await api('turns/' + id)).state).toBe('done'));
        const [prompt, , , , , options] = model.mock.calls[0];
        expect(prompt).toBe(text);
        expect(JSON.stringify(model.mock.calls)).not.toContain(instructions);
        // A recording is still automatic recognition, so it can't run a shell command.
        expect(options!.gate!({ id: 'c', name: 'bash', args: {} })).toContain('by voice');
        expect(JSON.stringify(await api('history'))).not.toContain(instructions);
        await api(
            'turns',
            { id, text, voice: { ...voice, instructions: 'New instruction' } },
            'POST',
            409
        );
    });
    it('keeps private requests out of history, memory, tools and the shared log', async () => {
        const { api, home, turn, model } = await paired();
        await new WorkspaceStore(home).ensure();
        cutoverLegacyMemory(home, { dryRun: false });
        openMemoryLedger(home).remember(
            { principal: 'owner' },
            { kind: 'preference', value: 'Favorite stone is jasper' }
        );
        const { memories } = await api('memory');
        await turn('Which stone is my favorite?');
        expect(model.mock.calls[0][5]?.context).toContain('jasper');
        await turn('Remember that my favorite stone is jade.', true);
        const [, , session, , , options] = model.mock.calls[1];
        expect(session).not.toBe('shared-session');
        expect(options).toMatchObject({
            ephemeral: true,
            recallWorkspace: false,
            allowedToolNames: []
        });
        expect(JSON.stringify(options)).not.toContain('jasper');
        for (const seen of [await api('history'), await api('events', { after: 0 })])
            expect(JSON.stringify(seen)).not.toContain('jade');
        expect((await api('memory')).memories).toEqual(memories);
    });
    it('saves what the owner typed, shows it with the reply and undoes it from there', async () => {
        const { api, home, turn, say, reviewed } = await paired();
        await new WorkspaceStore(home).ensure();
        cutoverLegacyMemory(home, { dryRun: false });
        const fact = 'Dentist is Dr. Vega';
        reviewed.mockReturnValue([
            { text: fact, replaces: undefined },
            { text: 'Owner has a cavity', replaces: undefined }
        ]);
        const last = async () => (await api('history')).messages.at(-1);
        // The same words by voice can be misheard, and a private turn is never kept.
        await say('my dentist is Dr. Vega');
        await turn('my dentist is Dr. Vega', true);
        await turn('What is a good name for a cat?');
        expect(reviewed).not.toHaveBeenCalled();
        await turn('my dentist is Dr. Vega');
        await vi.waitFor(async () => expect((await last()).saved).toHaveLength(1));
        const [note] = (await last()).saved;
        expect(note).toMatchObject({ text: fact, state: 'saved' });
        expect((await api('events', { after: 0 })).turns.at(-1).saved).toEqual([note]);
        // What the model made up is neither saved nor suggested.
        expect((await api('memory')).memories.map((m: { value: string }) => m.value)).toEqual([
            fact
        ]);
        expect((await api('inbox')).items).toEqual([]);
        await api(`memory/${note.id}/undo`, { revision: note.revision });
        expect((await last()).saved).toEqual([{ ...note, text: '', state: 'undone' }]);
        expect((await api('memory')).memories).toEqual([]);
        await api(`memory/${note.id}/undo`, { revision: note.revision }, 'POST', 404);
        // It stays out after Undo, until the owner asks to keep it.
        await turn('my dentist is Dr. Vega');
        await vi.waitFor(() => expect(reviewed).toHaveBeenCalledTimes(2));
        expect((await api('memory')).memories).toEqual([]);
        await turn('remember that my dentist is Dr. Vega');
        await vi.waitFor(async () => expect((await api('memory')).memories).toHaveLength(1));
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

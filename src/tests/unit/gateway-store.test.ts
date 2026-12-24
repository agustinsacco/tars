import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
    GatewayStore,
    HOST_DEVICE_ID,
    INVITE_TTL_MS,
    MAX_PENDING_PAIRINGS,
    PAIRING_TTL_MS,
    gatewayDatabasePath
} from '../../gateway/gateway-store.js';
import {
    approvePairing,
    createPairingInvite,
    declinePairing,
    getGatewayFingerprint,
    listGatewayDevices,
    listPendingPairings,
    revokeGatewayDevice
} from '../../gateway/gateway-owner.js';
import { normalizeInviteCode } from '../../gateway/gateway-secrets.js';

const homes: string[] = [];
const stores: GatewayStore[] = [];

function tempHome(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-gateway-store-'));
    homes.push(home);
    return home;
}

function openStore(home: string, now?: () => number): GatewayStore {
    const store = new GatewayStore(gatewayDatabasePath(home), { now });
    stores.push(store);
    return store;
}

function enroll(store: GatewayStore, name = 'Phone'): { token: string; deviceId: string } {
    const invite = store.createInvite();
    const started = store.startPairing(invite.code, name);
    if (!started) throw new Error('pairing did not start');
    store.decidePairing(started.id, 'approve');
    const claim = store.claimPairing(started.id, started.secret);
    if (claim.kind !== 'issued') throw new Error(`claim ${claim.kind}`);
    return claim;
}

afterEach(() => {
    for (const store of stores.splice(0)) {
        try {
            store.close();
        } catch {
            // already closed by the test
        }
    }
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe('GatewayStore', () => {
    it('creates an owner-only database and a stable fingerprint', () => {
        const home = tempHome();
        const store = openStore(home);
        const file = gatewayDatabasePath(home);
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
        expect(store.fingerprint()).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){4}$/);
        store.close();
        expect(openStore(home).fingerprint()).toBe(getGatewayFingerprint(home));
    });

    it('normalizes typed invite codes and rejects malformed ones', () => {
        expect(normalizeInviteCode('ab0o-1il2')).toBe('AB001112');
        expect(normalizeInviteCode('short')).toBeNull();
        expect(normalizeInviteCode('ABCD-EFGU')).toBeNull();
    });

    it('consumes an invite once and issues a token only after owner approval', () => {
        const store = openStore(tempHome());
        const invite = store.createInvite();
        const started = store.startPairing(invite.code.toLowerCase(), 'Pixel');
        expect(started).not.toBeNull();
        expect(store.startPairing(invite.code, 'Second')).toBeNull();
        const { id, secret } = started!;
        expect(store.claimPairing(id, secret)).toEqual({ kind: 'pending' });
        expect(store.claimPairing(id, 'wrong-secret')).toEqual({ kind: 'not_found' });
        expect(store.listPendingPairings().map((pairing) => pairing.id)).toEqual([id]);
        store.decidePairing(id, 'approve');
        const claim = store.claimPairing(id, secret);
        expect(claim.kind).toBe('issued');
        if (claim.kind !== 'issued') return;
        expect(claim.token).toMatch(/^tars_dev_/);
        expect(store.claimPairing(id, secret)).toEqual({ kind: 'claimed' });
        expect(store.authenticate(claim.token)?.id).toBe(claim.deviceId);
        expect(store.listDevices().map((device) => device.name)).toEqual(['Pixel']);
    });

    it('never stores tokens or pairing secrets in plain text', () => {
        const home = tempHome();
        const store = openStore(home);
        const invite = store.createInvite();
        const started = store.startPairing(invite.code, 'Phone')!;
        store.decidePairing(started.id, 'approve');
        const claim = store.claimPairing(started.id, started.secret);
        if (claim.kind !== 'issued') throw new Error('not issued');
        store.close();
        const bytes = Buffer.concat(
            ['', '-wal']
                .map((suffix) => gatewayDatabasePath(home) + suffix)
                .filter((file) => fs.existsSync(file))
                .map((file) => fs.readFileSync(file))
        ).toString('latin1');
        expect(bytes).not.toContain(claim.token);
        expect(bytes).not.toContain(started.secret);
        expect(bytes).not.toContain(invite.code.replace('-', ''));
    });

    it('expires invites and pairings', () => {
        let now = 1_000_000;
        const store = openStore(tempHome(), () => now);
        const stale = store.createInvite();
        now += INVITE_TTL_MS;
        expect(store.startPairing(stale.code, 'Late')).toBeNull();
        const fresh = store.createInvite();
        const started = store.startPairing(fresh.code, 'Phone')!;
        now += PAIRING_TTL_MS;
        expect(() => store.decidePairing(started.id, 'approve')).toThrow(/No pending pairing/);
        expect(store.claimPairing(started.id, started.secret)).toEqual({ kind: 'expired' });
    });

    it('replaces older invites and limits pending pairings', () => {
        const store = openStore(tempHome());
        const first = store.createInvite();
        const second = store.createInvite();
        expect(store.startPairing(first.code, 'Old')).toBeNull();
        expect(store.startPairing(second.code, 'New')).not.toBeNull();
        for (let index = 1; index < MAX_PENDING_PAIRINGS; index += 1)
            expect(store.startPairing(store.createInvite().code, `D${index}`)).not.toBeNull();
        expect(() => store.startPairing(store.createInvite().code, 'Extra')).toThrow(/Too many/);
    });

    it('lets the owner decline, approve and revoke through the local functions', () => {
        const home = tempHome();
        const store = openStore(home);
        const declined = store.startPairing(createPairingInvite(home).code, 'Declined')!;
        const approved = store.startPairing(createPairingInvite(home).code, 'Approved')!;
        expect(listPendingPairings(home).map((pairing) => pairing.name)).toEqual([
            'Declined',
            'Approved'
        ]);
        declinePairing(home, declined.id);
        approvePairing(home, approved.id);
        expect(() => approvePairing(home, declined.id)).toThrow(/No pending pairing/);
        expect(store.claimPairing(declined.id, declined.secret)).toEqual({ kind: 'declined' });
        const claim = store.claimPairing(approved.id, approved.secret);
        if (claim.kind !== 'issued') throw new Error('not issued');
        expect(listGatewayDevices(home).map((device) => device.id)).toEqual([claim.deviceId]);
        const before = store.dataVersion();
        expect(revokeGatewayDevice(home, claim.deviceId)).toBe(true);
        expect(revokeGatewayDevice(home, claim.deviceId)).toBe(false);
        expect(store.dataVersion()).not.toBe(before);
        expect(store.authenticate(claim.token)).toBeNull();
        expect(store.revokedDeviceIds()).toEqual([HOST_DEVICE_ID, claim.deviceId]);
    });

    it('migrates v2 history and persists only file names and types on new user messages', () => {
        const home = tempHome();
        const original = openStore(home);
        const { deviceId } = enroll(original);
        const input = {
            id: 'shared-old',
            deviceId,
            isPrivate: false,
            requestMac: 'a',
            text: 'old'
        };
        original.admitTurn(input);
        original.close();
        const db = new DatabaseSync(gatewayDatabasePath(home));
        db.exec('ALTER TABLE messages DROP COLUMN files; PRAGMA user_version=2');
        db.close();
        const migrated = openStore(home);
        const file = { name: 'note.txt', mime: 'text/plain', data: 'never persist this' };
        migrated.admitTurn({ ...input, id: 'shared-new', text: 'new', files: [file] });
        migrated.close();
        expect(fs.readFileSync(gatewayDatabasePath(home)).toString('latin1')).not.toContain(
            file.data
        );
        const history = openStore(home).listHistory(10);
        expect(history.map(({ text, files }) => [text, files])).toEqual([
            ['old', undefined],
            ['new', [{ name: file.name, mime: file.mime }]]
        ]);
    });

    it('keeps private turns out of history and never overwrites a terminal turn', () => {
        const store = openStore(tempHome());
        const { deviceId } = enroll(store);
        store.admitTurn({
            id: 'shared-1',
            deviceId,
            isPrivate: false,
            requestMac: 'a',
            text: 'hi'
        });
        store.admitTurn({
            id: 'secret-1',
            deviceId,
            isPrivate: true,
            requestMac: 'b',
            text: 'psst'
        });
        expect(store.updateTurn('shared-1', 'running', null)).toBe(true);
        expect(store.updateTurn('shared-1', 'done', 'hello')).toBe(true);
        expect(store.updateTurn('shared-1', 'cancelled', '')).toBe(false);
        expect(store.updateTurn('secret-1', 'running', null)).toBe(true);
        expect(store.updateTurn('secret-1', 'done', 'whisper')).toBe(true);
        expect(store.findTurn('secret-1')).toMatchObject({ state: 'done', result: null });
        expect(store.listHistory(10).map(({ role, text }) => [role, text])).toEqual([
            ['user', 'hi'],
            ['assistant', 'hello']
        ]);
    });

    it('fails interrupted work on recovery instead of replaying it', () => {
        const store = openStore(tempHome());
        const { deviceId } = enroll(store);
        store.admitTurn({ id: 'queued-1', deviceId, isPrivate: false, requestMac: 'a', text: 'q' });
        store.admitTurn({ id: 'running-1', deviceId, isPrivate: true, requestMac: 'b', text: 'r' });
        store.updateTurn('running-1', 'running', null);
        expect(store.failInterruptedTurns('Interrupted')).toBe(2);
        expect(store.findTurn('queued-1')).toMatchObject({
            state: 'failed',
            result: 'Interrupted'
        });
        expect(store.findTurn('running-1')).toMatchObject({ state: 'failed', result: null });
    });

    it('adds tool cards as a separate table without a schema bump and tolerates bad rows', () => {
        const home = tempHome();
        const original = openStore(home);
        const { deviceId } = enroll(original);
        const turn = (id: string, isPrivate = false) =>
            original.admitTurn({ id, deviceId, isPrivate, requestMac: id, text: id });
        turn('before-tools');
        original.close();
        // A database written by the previous release has no tool table.
        const db = new DatabaseSync(gatewayDatabasePath(home));
        db.exec('DROP TABLE turn_tools; DROP TABLE turn_cards');
        db.close();
        const store = openStore(home);
        const card = { name: 'calendar', state: 'done', elapsedMs: 12 } as const;
        for (const id of ['before-tools', 'secret-tools', 'failed-tools', 'bad-tools']) {
            if (id !== 'before-tools')
                store.admitTurn({
                    id,
                    deviceId,
                    isPrivate: id === 'secret-tools',
                    requestMac: id,
                    text: id
                });
            store.updateTurn(id, 'running', null);
        }
        expect(store.updateTurn('before-tools', 'done', 'reply', [card])).toBe(true);
        expect(store.updateTurn('secret-tools', 'done', 'whisper', [card])).toBe(true);
        expect(store.updateTurn('failed-tools', 'failed', 'notice', [card])).toBe(true);
        // Invalid cards never block the state change.
        expect(
            store.updateTurn('bad-tools', 'done', 'ok', [
                { name: '', label: 'Shell', state: 'done', elapsedMs: 1 }
            ])
        ).toBe(true);
        expect(store.turnTools('before-tools')).toEqual([{ ...card, label: 'Calendar' }]);
        expect(store.turnTools('secret-tools')).toBeUndefined();
        expect(store.turnTools('failed-tools')).toEqual([{ ...card, label: 'Calendar' }]);
        expect(store.turnTools('bad-tools')).toBeUndefined();
        expect(store.findTurn('bad-tools')!.state).toBe('done');
        store.close();
        const raw = new DatabaseSync(gatewayDatabasePath(home));
        expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
        raw.prepare("UPDATE turn_cards SET cards='not json' WHERE turn_id='failed-tools'").run();
        // A turn from TARS 1.66 has only the older row.
        raw.prepare("DELETE FROM turn_cards WHERE turn_id='before-tools'").run();
        raw.close();
        const reopened = openStore(home);
        expect(reopened.turnTools('failed-tools')).toBeUndefined();
        expect(
            reopened.listHistory(10).map(({ role, text, tools }) => [role, text, tools])
        ).toEqual([
            ['user', 'before-tools', undefined],
            ['user', 'failed-tools', undefined],
            ['user', 'bad-tools', undefined],
            ['assistant', 'reply', [{ ...card, label: 'Calendar' }]],
            ['assistant', 'ok', undefined]
        ]);
    });
});

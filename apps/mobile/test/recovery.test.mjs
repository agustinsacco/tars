import assert from 'node:assert/strict';
import test from 'node:test';
import { recovery, readInvite } from '../src/recovery.ts';

test('a rejected request allows one fresh check, not an endless retry', () => {
    assert.equal(recovery('AUTH', 0).delay, 2500);
    assert.equal(recovery('AUTH', 1).delay, 0);
    assert.match(recovery('AUTH', 1).message, /pairing is saved/);
});

test('offline retries back off and stop; identity errors and Back never reopen', () => {
    assert.deepEqual(
        Array.from({ length: 7 }, (_, i) => recovery('NETWORK', i).delay),
        [2500, 5000, 10000, 20000, 30000, 0, 0]
    );
    for (const issue of [null, 'LOCKED', 'IDENTITY', 'VERIFY', 'unknown'])
        assert.equal(recovery(issue, 0).delay, 0);
    assert.equal(recovery(null, 0).message, '');
});

test('scanning populates only the three invite fields for host verification', () => {
    const invite = { url: 'https://host.test', code: 'example', fingerprint: 'example-pin' };
    assert.deepEqual(readInvite(JSON.stringify({ ...invite, token: 'unused' })), invite);
    for (const raw of [
        'bad',
        'null',
        '{}',
        JSON.stringify({ ...invite, url: 'http://host.test' }),
        JSON.stringify({ ...invite, code: 1 }),
        JSON.stringify({ ...invite, fingerprint: '' }),
        JSON.stringify({ ...invite, code: 'x'.repeat(257) })
    ]) {
        assert.throws(() => readInvite(raw), /Scan a Tars invite/);
    }
});

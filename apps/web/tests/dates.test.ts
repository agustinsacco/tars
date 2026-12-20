import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daysFor, instantFor, wallTime } from '../src/dates.ts';

test('calendar uses the host zone rather than the device offset', () => {
    assert.equal(wallTime(new Date('2026-01-01T00:50:00Z'), 'America/Toronto'), '2025-12-31T19:50');
    assert.equal(instantFor('2026-01-01T00:50', 'Asia/Kathmandu'), '2025-12-31T19:05:00.000Z');
});
test('first repeated hour is selected and nonexistent time is rejected', () => {
    assert.equal(instantFor('2026-11-01T01:30', 'America/Toronto'), '2026-11-01T05:30:00.000Z');
    assert.equal(instantFor('2026-03-08T02:30', 'America/Toronto'), null);
});
test('agenda crosses month and year boundaries', () => {
    assert.equal(daysFor('2026-01-01', false)[0], '2025-12-29');
    assert.ok(daysFor('2028-02-01', true).includes('2028-02-29'));
});

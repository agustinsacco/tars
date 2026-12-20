import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daysFor, eventTimes, instantFor, wallTime } from '../src/dates.ts';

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

test('all-day dates stay on provider days, excluding the final midnight', () => {
    assert.deepEqual(
        eventTimes({ allDay: true, start: '2026-04-01', end: '2026-04-03' }, 'America/Toronto'),
        {
            firstDay: '2026-04-01',
            lastDay: '2026-04-02',
            start: '2026-04-01',
            end: '2026-04-02'
        }
    );
    const timed = eventTimes(
        { allDay: true, start: '2026-03-08T05:00:00Z', end: '2026-03-09T04:00:00Z' },
        'America/Toronto'
    );
    assert.equal(timed.firstDay, '2026-03-08');
    assert.equal(timed.lastDay, '2026-03-08');
});

test('timed events include overnight spans, exact instants and partial final minutes', () => {
    const start = '2026-06-01T03:30:00Z';
    const times = (end: string) => eventTimes({ start, end, allDay: false }, 'America/Toronto');
    assert.equal(times(start).start, '2026-05-31T23:30');
    assert.equal(times(start).lastDay, '2026-05-31');
    assert.equal(times('2026-06-01T04:00:00Z').lastDay, '2026-05-31');
    assert.equal(times('2026-06-01T04:00:01Z').lastDay, '2026-06-01');
});

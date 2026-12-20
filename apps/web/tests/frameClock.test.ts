import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrameClock } from '../src/frameClock.ts';

// Simulate input clocks independently of replies, including mobile latency longer than two frames.
test('one hour of virtual microphone time tolerates 310–530 ms round trips and burst delivery', () => {
    const clock = new FrameClock();
    const packets: { seq: number; at: number }[] = [];
    const count = 60 * 60 * 7.5;
    let peak = 0;
    for (let i = 0; i < count; i++) {
        const now = (i * 1000) / 7.5;
        while (packets.length && packets[0].at <= now) {
            const { seq, at } = packets.shift()!;
            assert.ok(clock.receive(seq, at) >= 310);
        }
        const seq = clock.push(now);
        assert.equal(seq, i);
        packets.push({
            seq: i,
            at: Math.max(packets.at(-1)?.at ?? 0, now + 310 + ((i * 97) % 221))
        });
        peak = Math.max(peak, clock.depth);
        assert.ok(clock.lead >= 25 && clock.lead <= 134);
    }
    for (const { seq, at } of packets) clock.receive(seq, at);
    assert.ok(peak >= 4);
    assert.equal(clock.depth, 0);
    assert.equal(clock.dropped, 0);
});
test('stalled transport cannot accumulate microphone data or create sequence gaps', () => {
    const clock = new FrameClock();
    for (let i = 0; i < 6; i++) assert.equal(clock.push(i * 133), i);
    for (let i = 0; i < 4; i++) assert.equal(clock.push(800 + i * 133), undefined);
    assert.equal(clock.depth, 6);
    assert.equal(clock.oldest, 0);
    assert.equal(clock.dropped, 4);
    assert.throws(() => clock.receive(1, 1340));
    assert.equal(clock.receive(0, 1350), 1350);
    assert.equal(clock.push(1360), 6);
    assert.throws(() => clock.receive(0, 1400));
    for (let i = 1; i <= 6; i++) clock.receive(i, 1450);
    assert.throws(() => clock.receive(7, 1451));
});

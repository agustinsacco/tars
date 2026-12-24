import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TurnGate } from '../src/turnGate.ts';
import { AudioWindow } from '../src/frameClock.ts';

const input = new Float32Array(480).fill(0.052);
const quiet = new Float32Array(480);

test('post-AEC speech preserves onset at every interruption speed without passing quiet echo', () => {
    for (const delay of [60, 100, 160]) {
        const gate = new TurnGate();
        for (let i = 0; i < 300; i++)
            assert.equal(gate.step(quiet, 20, 0.005, true, 0.15, delay, true).pass, false);
        const first = input.slice();
        for (let t = 20; t <= delay; t += 20) {
            const result = gate.step(t === 20 ? first : input, 20, 0.052, true, 0.15, delay, true);
            assert.equal(result.pass, t === delay);
            if (result.pass) {
                assert.equal(result.prefix?.length, 14);
                assert.equal(result.prefix?.filter((chunk) => chunk === first).length, 1);
                assert.equal(result.detectionMs, delay);
            }
        }
        gate.tail(100);
        assert.equal(gate.guarded, false);
        assert.ok(gate.overlap);
        for (let i = 0; i < 120; i++)
            assert.equal(gate.step(quiet, 20, 0, false, 0, delay, true).pass, true);
        assert.ok(gate.overlap);
        gate.finish();
        assert.equal(gate.overlap, false);
    }
});

test('speech at playback end is not held behind a fresh silence timer', () => {
    for (const enabled of [true, false]) {
        const gate = new TurnGate();
        for (let i = 0; i < 10; i++)
            assert.equal(gate.step(quiet, 20, 0, true, 0, 100, enabled).pass, false);
        gate.tail(20);
        let first = 0;
        for (let i = 1; i < 50; i++) {
            const result = gate.step(input, 20, 0.031, false, 0, 100, enabled);
            if (result.pass && !first) first = i * 20;
            if (!enabled) assert.equal(result.prefix, undefined);
        }
        assert.equal(first, enabled ? 100 : 160);
        assert.ok(gate.overlap);
        gate.reset();
        assert.ok(!gate.overlap);
    }
});

test('a sound without words raises the bar for a few seconds, never above a clear voice', () => {
    const gate = new TurnGate();
    const step = (level: number) => gate.step(quiet, 20, level, true, 0.05, 100, true).pass;
    const opens = (level: number) => {
        for (let i = 0; i < 8; i++) if (step(level)) return true;
        return false;
    };
    assert.ok(opens(0.03));
    for (let i = 0; i < 30; i++) step(0.03);
    gate.ignore();
    assert.ok(!gate.overlap);
    assert.equal(opens(0.03), false, 'the same hum opens the gate again');
    assert.ok(opens(0.09), 'a voice no longer opens the gate');
    gate.finish();
    for (let i = 0; i < 500; i++) step(0);
    assert.ok(opens(0.03), 'the bar never comes back down');
});

test('one virtual hour with repeated one-second stalls: six on the wire, no repeats, no loss', () => {
    const window = new AudioWindow();
    const wire: number[] = [];
    let peak = 0,
        received = 0,
        recoveries = 0;
    const send = (seq: number, pcm: string, muted: boolean) => {
        assert.equal(pcm, String(seq));
        assert.equal(muted, seq % 7 === 0);
        wire.push(seq);
        assert.ok(wire.length <= 6);
    };
    const drain = (now: number) => {
        while (wire.length) {
            const seq = wire.shift()!;
            assert.equal(seq, received++);
            const r = window.receive(seq, now, send);
            assert.ok(r);
            if (r.recovered) recoveries++;
        }
    };
    for (let i = 0; i < 27000; i++) {
        const now = (i * 1000) / 7.5;
        if (i % 75 >= 8) drain(now);
        assert.ok(window.push(String(i), i % 7 === 0, now, send));
        peak = Math.max(peak, window.depth);
    }
    drain(3600000);
    // One pending frame before the stall, then eight captures (six sent, three local).
    assert.deepEqual([received, peak, recoveries], [27000, 9, 360]);
});

test('stale data is never sent after a long stall or a mute boundary', () => {
    for (const mute of [false, true]) {
        const window = new AudioWindow();
        const sent: string[] = [];
        const send = (_: number, data: string) => sent.push(data);
        for (let i = 0; i < 12; i++) assert.ok(window.push(String(i), false, i * 133, send));
        assert.equal(window.push('overflow', false, 1500, send), false);
        if (mute) {
            window.clear();
            assert.ok(window.push('silence', true, 1500, send));
            window.receive(0, 1510, send);
            assert.equal(sent.pop(), 'silence');
        } else assert.equal(window.receive(0, 1600, send), undefined);
        assert.deepEqual(sent, ['0', '1', '2', '3', '4', '5']);
    }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RealtimePcm, decodeRealtimePcm } from '../src/realtimePcm.ts';

test('RealtimePcm clocks exact 24 kHz PCM16 LE packets without drift across worklet boundaries', () => {
    for (const rate of [16_000, 24_000, 44_100, 48_000, 96_000]) {
        const stream = new RealtimePcm();
        const frame = new Float32Array(rate / 50).fill(-0.25);
        const packets: string[] = [];
        for (let i = 0; i < 100; i++) {
            stream.push(frame, rate, (pcm) => packets.push(pcm));
            assert.equal(packets.length, Math.floor(((i + 1) * 480) / 3200));
        }
        for (const packet of packets) {
            const bytes = Buffer.from(packet, 'base64');
            assert.equal(bytes.length, 6400);
            assert.equal(bytes.toString('base64'), packet);
            assert.equal(bytes.readInt16LE(), -8192);
            assert.ok(decodeRealtimePcm(packet)?.every((n) => n === -0.25));
        }
    }
});

test('RealtimePcm downsamples across callbacks and clips both polarities', () => {
    const stream = new RealtimePcm();
    stream.push(new Float32Array([0.5]), 48000, () => assert.fail('early frame'));
    const input = new Float32Array(6399);
    input.set([0, 2, 2, -2, -2]);
    const frames: string[] = [];
    stream.push(input, 48000, (pcm) => frames.push(pcm));
    assert.equal(frames.length, 1);
    assert.deepEqual([...decodeRealtimePcm(frames[0])!.slice(0, 4)], [0.25, 32767 / 32768, -1, 0]);
});

test('decodeRealtimePcm accepts explicit silence but rejects padding tricks and non-frame audio', () => {
    assert.equal(decodeRealtimePcm(''), undefined);
    const packet = Buffer.alloc(6400).toString('base64');
    for (const malformed of [
        'AAA=',
        packet.slice(1),
        packet + ' ',
        packet.slice(0, -3) + 'B==',
        Buffer.alloc(6401).toString('base64'),
        '!'.repeat(packet.length)
    ])
        assert.throws(() => decodeRealtimePcm(malformed));
});

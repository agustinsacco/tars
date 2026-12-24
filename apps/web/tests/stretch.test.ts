import { test } from 'node:test';
import assert from 'node:assert/strict';
import { speakingRate, Stretch } from '../src/stretch.ts';

const rate = 24000;
const tone = (hz: number, seconds: number) =>
    Float32Array.from(
        { length: rate * seconds },
        (_, i) => 0.4 * Math.sin((2 * Math.PI * hz * i) / rate)
    );
const crossings = (data: Float32Array) => {
    let count = 0;
    for (let i = 1; i < data.length; i++) if (data[i - 1] < 0 && data[i] >= 0) count++;
    return count / (data.length / rate);
};
function run(speed: number, input: Float32Array, packet: number) {
    const stretch = new Stretch(speed, rate);
    const parts: number[] = [];
    for (let i = 0; i < input.length; i += packet)
        parts.push(...stretch.push(input.slice(i, i + packet)));
    parts.push(...stretch.push(new Float32Array(0), true));
    return Float32Array.from(parts);
}

test('changes the length and not the pitch, however the audio arrives', () => {
    for (const speed of [0.9, 1.2, 1.8])
        for (const packet of [977, 9600]) {
            const input = tone(180, 2);
            const output = run(speed, input, packet);
            assert.equal(output.length, Math.round(input.length / speed));
            assert.ok(Math.abs(crossings(output) - 180) < 3, `${speed}: ${crossings(output)}`);
            // No clicks: a join never jumps more than the wave itself moves.
            let jump = 0;
            for (let i = 1; i < output.length; i++)
                jump = Math.max(jump, Math.abs(output[i] - output[i - 1]));
            assert.ok(jump < 0.05, `${speed}: ${jump}`);
        }
});

test('passes normal speed through, handles tiny clips and refuses nonsense', () => {
    const input = tone(200, 0.1);
    assert.equal(new Stretch(1, rate).push(input), input);
    assert.equal(run(1.2, input.slice(0, 7), 3).length, 6);
    assert.equal(run(1.2, new Float32Array(0), 10).length, 0);
    assert.throws(() => new Stretch(Number.NaN, rate));
    assert.equal(speakingRate('1.0×'), 1.2);
    assert.equal(speakingRate('nonsense'), 1.2);
    assert.ok(speakingRate('1.5×') <= 2);
});

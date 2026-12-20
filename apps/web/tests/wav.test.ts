import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wav, speechChunks, SpeechDetector } from '../src/wav.ts';

test('48 kHz samples become clipped, mono PCM16 16 kHz WAV', async () => {
    const blob = wav(new Float32Array([-2, -2, -2, 0, 0, 0, 1, 1, 1]), 48000);
    assert.equal(blob.type, 'audio/wav');
    assert.equal(blob.size, 50);
    const data = new DataView(await blob.arrayBuffer());
    assert.equal(data.getUint32(4, true), 42);
    assert.equal(data.getUint16(20, true), 1);
    assert.equal(data.getUint16(22, true), 1);
    assert.equal(data.getUint32(24, true), 16000);
    assert.equal(data.getUint32(28, true), 32000);
    assert.equal(data.getUint16(34, true), 16);
    assert.equal(data.getUint32(40, true), 6);
    assert.deepEqual(
        [44, 46, 48].map((i) => data.getInt16(i, true)),
        [-32768, 0, 32767]
    );
});
test('bounds audio and tolerates non-integral resampling ratios', () => {
    assert.equal(wav(new Float32Array(44100 * 31), 44100).size, 44 + 32000 * 30);
});
test('barge-in ignores impulses and endpointing waits for speech then silence', () => {
    const detector = new SpeechDetector(),
        quiet = new Float32Array(320),
        voice = new Float32Array(320).fill(0.12);
    detector.push(voice, 16000);
    for (let i = 0; i < 75; i++) assert.equal(detector.push(quiet, 16000), false);
    assert.equal(detector.speaking, false);
    for (let i = 0; i < 7; i++) detector.push(voice, 16000);
    assert.equal(detector.speaking, true);
    for (let i = 0; i < 50; i++) assert.equal(detector.push(quiet, 16000), false);
    assert.equal(detector.push(quiet, 16000), true);
});

test('speech chunks prefer sentences, preserve words and never send empty or broken Unicode', () => {
    const sentence = 'A useful word '.repeat(12).trim() + '.';
    assert.deepEqual(speechChunks(` ${sentence}\n${sentence} `), [sentence, sentence]);
    const text = 'a'.repeat(239) + '📅'.repeat(241);
    const chunks = speechChunks(text);
    assert.equal(chunks.join(''), text);
    assert.ok(chunks.every((part) => part.length <= 240 && part.length && part.isWellFormed()));
    assert.deepEqual(speechChunks('   \n  '), []);
    assert.deepEqual(speechChunks('five '.repeat(49)), ['five '.repeat(48).trim(), 'five']);
});

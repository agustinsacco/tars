import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newestBuild } from './android.mjs';

const signer = 'a'.repeat(64);
const release = (build, change = {}, asset = {}) => ({
    tag_name: `android-${build}`,
    draft: false,
    prerelease: false,
    published_at: '2030-01-02T03:04:05Z',
    body: `Android signer SHA-256: ${signer}\n\nNotes`,
    assets: [
        {
            name: 'tars.apk',
            state: 'uploaded',
            size: 9,
            digest: `sha256:${'b'.repeat(64)}`,
            browser_download_url: `https://github.com/agustinsacco/tars/releases/download/android-${build}/tars.apk`,
            ...asset
        }
    ],
    ...change
});

test('takes the highest build number, not the newest server release', () => {
    const list = [{ ...release(1), tag_name: 'v1.70.0' }, release(9), release(31), release(10)];
    assert.deepEqual(newestBuild(list, signer), {
        build: 31,
        published: '2030-01-02',
        url: 'https://github.com/agustinsacco/tars/releases/download/android-31/tars.apk',
        size: 9,
        sha256: 'b'.repeat(64),
        signer
    });
});

test('skips a build that is unfinished, or that someone else signed', () => {
    const bad = [
        release(40, { draft: true }),
        release(41, { prerelease: true }),
        release(42, { assets: [] }),
        release(43, { body: `Android signer SHA-256: ${'c'.repeat(64)}` }),
        release(44, {}, { digest: null }),
        release(45, {}, { state: 'starter' }),
        release(46, {}, { browser_download_url: 'https://example.com/tars.apk' }),
        release(47, { body: null })
    ];
    assert.equal(newestBuild([...bad, release(31)], signer).build, 31);
    assert.equal(newestBuild(bad, signer), undefined);
});

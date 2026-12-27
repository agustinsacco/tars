// Asks a running site for the addresses that only the web server knows.
// Usage: node scripts/check-server.mjs <origin>
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const origin = process.argv[2];
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const android = read('../src/release/android.json');
const get = (path) => fetch(origin + path, { redirect: 'manual' });

async function check() {
    const app = await get('/tars.apk');
    assert.equal(app.status, 302);
    assert.equal(app.headers.get('location'), android.url);
    assert.match(app.headers.get('cache-control'), /no-store/);
    for (const [path, status] of [
        ['/', 200],
        ['/start/', 200],
        ['/privacy', 200],
        ['/moved.conf', 404],
        ['/404.html', 404]
    ])
        assert.equal((await get(path)).status, status, path);
    const missing = await get('/no-such-page');
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /Back to TARS/);
    for (const [from, to] of Object.entries(read('moved.json')))
        for (const path of [from, `${from}/`]) {
            const response = await get(path);
            assert.equal(response.status, 301, path);
            assert.equal(response.headers.get('location'), to, path);
        }
}

// During a deployment the old server can still answer for some seconds.
for (let tries = 1; ; tries++)
    try {
        await check();
        break;
    } catch (error) {
        if (tries === 10) throw error;
        console.log(`Try ${tries}: ${error.message.split('\n')[0]}`);
        await new Promise((done) => setTimeout(done, 5000));
    }
console.log(`${origin}: pages, old addresses and /tars.apk (build ${android.build}) answer.`);

// Asks a running site for the addresses that only the web server knows.
// Usage: node scripts/check-server.mjs <origin>
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const origin = process.argv[2];
const android = JSON.parse(
    readFileSync(new URL('../src/release/android.json', import.meta.url), 'utf8')
);
const get = (path) => fetch(origin + path, { redirect: 'manual' });

const app = await get('/tars.apk');
assert.equal(app.status, 302);
assert.equal(app.headers.get('location'), android.url);
assert.match(app.headers.get('cache-control'), /no-store/);
for (const [path, status] of [
    ['/', 200],
    ['/getting-started/android', 200],
    ['/moved.conf', 404],
    ['/no-such-page', 404]
])
    assert.equal((await get(path)).status, status, path);
console.log(`${origin}: pages and /tars.apk (build ${android.build}) answer.`);

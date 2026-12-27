// Prints the nginx rules for addresses that point somewhere else.
import { readFileSync } from 'node:fs';

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const { url } = read('../src/release/android.json');
if (!/^https:\/\/github\.com\/[\w./-]+\/tars\.apk$/.test(url)) throw new Error('Bad app address');

console.log(`location = /tars.apk {
    add_header Cache-Control no-store always;
    return 302 ${url};
}`);
// Pages of the guide before 2027. Links to them are still out there.
for (const [from, to] of Object.entries(read('moved.json'))) {
    if (!/^(?:\/[a-z-]+){2}$/.test(from) || !/^\/(?:[a-z]+\/(?:#[a-z-]+)?)?$/.test(to))
        throw new Error(`Bad address: ${from}`);
    console.log(`location ~ ^${from}/?$ { return 301 ${to}; }`);
}

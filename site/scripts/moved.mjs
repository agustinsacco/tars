// Prints the nginx rules for addresses that point somewhere else.
import { readFileSync } from 'node:fs';

const { url } = JSON.parse(
    readFileSync(new URL('../src/release/android.json', import.meta.url), 'utf8')
);
if (!/^https:\/\/github\.com\/[\w./-]+\/tars\.apk$/.test(url)) throw new Error('Bad app address');

console.log(`location = /tars.apk {
    add_header Cache-Control no-store always;
    return 302 ${url};
}`);

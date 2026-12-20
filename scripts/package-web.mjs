import { cp, readFile, stat } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';

const build = new URL('../apps/web/dist/', import.meta.url);
const destination = new URL('../dist/web/', import.meta.url);
for (const name of ['index.html', 'capture.js']) {
    if (!(await stat(new URL(name, build))).isFile()) throw new Error(`Web build missing ${name}`);
}
const html = await readFile(new URL('index.html', build), 'utf8');
if (!html.includes('/assets/'))
    throw new Error('Expected built app shell, not the Vite development entry');
await cp(fileURLToPath(build), fileURLToPath(destination), { recursive: true });

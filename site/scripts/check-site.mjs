// Offline smoke test for the built public site. Use the web client's existing browser toolchain.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join, resolve } from 'node:path';

const { chromium } = createRequire(new URL('../../apps/web/package.json', import.meta.url))(
    '@playwright/test'
);
const dist = resolve(import.meta.dirname, '../dist');
const origin = 'https://docs.invalid';
const file = (path) => join(dist, path, extname(path) ? '' : 'index.html');
const pages = readdirSync(dist, { recursive: true }).filter((path) => path.endsWith('index.html'));
const errors = [];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
try {
    const page = await browser.newPage({
        viewport: { width: 320, height: 780 },
        reducedMotion: 'reduce'
    });
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.origin === origin && existsSync(file(url.pathname)))
            return route.fulfill({ path: file(url.pathname) });
        errors.push(url.href);
        return route.abort();
    });
    for (const path of pages) {
        await page.goto(`${origin}/${path.replace('index.html', '')}`);
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320, path);
        for (const href of await page.evaluate(() => Array.from(document.links, (a) => a.href))) {
            const url = new URL(href);
            if (url.origin !== origin) continue;
            const target = file(url.pathname);
            assert.ok(existsSync(target), `${path}: ${href}`);
            if (url.hash)
                assert.ok(
                    readFileSync(target, 'utf8').includes(`id="${url.hash.slice(1)}"`),
                    `${path}: ${href}`
                );
        }
    }
    await page.goto(origin);
    const preview = page.getByRole('button', { name: 'Preview a voice turn' });
    await page.locator('.preview button:enabled').waitFor();
    await preview.press('Enter');
    await page.getByText('listening', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await preview.waitFor();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await preview.click();
    for (const phase of ['listening', 'checking', 'speaking']) {
        await page.getByText(phase, { exact: true }).waitFor();
    }
    await page.getByRole('button', { name: 'Replay voice turn' }).click();
    await page.getByRole('button', { name: 'Stop preview' }).click();
    await preview.waitFor();
    assert.deepEqual(errors, []);
    console.log(`${pages.length} pages: mobile layout, internal links and voice preview passed.`);
} finally {
    await browser.close();
}

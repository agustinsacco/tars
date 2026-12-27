// Use the web client's Playwright installation. All requests terminate in the built site.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join, resolve } from 'node:path';

const { chromium } = createRequire(new URL('../../apps/web/package.json', import.meta.url))(
    '@playwright/test'
);
const dist = resolve(import.meta.dirname, '../dist');
const origin = 'https://tars.saccolabs.com';
const file = (path) => join(dist, path, extname(path) ? '' : 'index.html');
const pages = readdirSync(dist, { recursive: true }).filter((path) => path.endsWith('.html'));
const ids = new Map();
const links = new Map();
const errors = [];
const requests = [];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });

async function offlinePage(options = {}) {
    const page = await browser.newPage({
        reducedMotion: 'reduce',
        permissions: ['clipboard-read', 'clipboard-write'],
        serviceWorkers: 'block',
        ...options
    });
    page.setDefaultTimeout(5000);
    page.on('pageerror', (error) => errors.push(`${page.url()}: ${error.message}`));
    page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`${page.url()}: ${msg.text()}`);
    });
    await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        const path = file(url.pathname);
        if (url.origin === origin && existsSync(path)) {
            requests.push(statSync(path).size);
            return route.fulfill({ path });
        }
        errors.push(`${page.url()} requested ${url.href}`);
        return route.abort();
    });
    return page;
}

// All text in the site uses opaque sRGB on solid colours. Ignore decorative gradients.
function lowContrast() {
    function luminance(color) {
        const [r, g, b] = color.match(/\d+/g).map((value) => {
            const n = Number(value) / 255;
            return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    const issues = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
        const text = walker.currentNode;
        const el = text.parentElement;
        if (!text.textContent.trim() || !el.checkVisibility()) continue;
        let bg = el;
        while (bg.parentElement && getComputedStyle(bg).backgroundColor === 'rgba(0, 0, 0, 0)') {
            bg = bg.parentElement;
        }
        const a = luminance(getComputedStyle(el).color);
        const b = luminance(getComputedStyle(bg).backgroundColor);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        if (ratio < 4.5) issues.push(`${text.textContent.slice(0, 50)}: ${ratio.toFixed(2)}`);
    }
    return issues;
}

async function checkPage(page, path) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/${path.replace(/index\.html$/, '')}`);
    await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(
            Array.from(document.images, (img) => {
                img.loading = 'eager';
                return img.decode();
            })
        );
        document.querySelectorAll('details').forEach((details) => (details.open = true));
    });
    assert.equal(await page.locator('h1').count(), 1, path);
    assert.equal(await page.locator('article :is(h2,h3):not([id])').count(), 0, path);
    ids.set(
        join(dist, path),
        new Set(await page.locator('[id]').evaluateAll((els) => els.map((el) => el.id)))
    );
    links.set(
        path,
        await page.evaluate(() => [
            ...Array.from(document.querySelectorAll('a[href],link[href]'), (node) => node.href),
            document.querySelector('meta[property="og:image"]').content
        ])
    );
    for (const width of [1440, 768, 320]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, path);
        assert.deepEqual(await page.evaluate(lowContrast), [], `${path}: contrast at ${width}`);
    }
    if (await page.locator('article').count()) {
        const menu = page.getByRole('button', { name: 'Guide', exact: true });
        await menu.press('Enter');
        await page.locator('dialog[open] #guides').waitFor();
        assert.deepEqual(await page.evaluate(lowContrast), [], `${path}: drawer`);
        await page.keyboard.press('Escape');
        await page.locator('dialog').waitFor({ state: 'hidden' });
        await page.locator('#menu:focus').waitFor();
    }
    for (const block of await page.locator('pre').all()) {
        const text = await block.locator('code').textContent();
        await block.getByRole('button', { name: /^Copy/ }).click();
        await page.waitForFunction(
            async (expected) => (await navigator.clipboard.readText()) === expected,
            text.replace(/\n$/, '')
        );
    }
}

function checkLinks() {
    // Old addresses are redirected by the web server, so check where they lead.
    const moved = JSON.parse(readFileSync(new URL('moved.json', import.meta.url), 'utf8'));
    links.set(
        'moved.json',
        Object.values(moved).map((to) => origin + to)
    );
    for (const [source, hrefs] of links) {
        for (const href of hrefs) {
            const url = new URL(href);
            if (url.origin !== origin || url.pathname === '/tars.apk') continue;
            const target = file(url.pathname);
            assert.ok(existsSync(target), `${source}: missing ${href}`);
            if (url.hash)
                assert.ok(
                    ids.get(target)?.has(decodeURIComponent(url.hash.slice(1))),
                    `${source}: missing ${href}`
                );
        }
    }
}

async function checkHome(page) {
    requests.length = 0;
    await page.goto(origin);
    await page.evaluate(() => document.fonts.ready);
    await page.locator('#machine').waitFor();
    const bytes = requests.reduce((a, b) => a + b, 0);
    console.log(`Home: ${bytes} bytes uncompressed in ${requests.length} requests.`);
    assert.ok(bytes < 250000);
    for (const [width, height] of [
        [1440, 900],
        [1280, 720],
        [1024, 768],
        [768, 1024],
        [430, 932],
        [390, 844],
        [393, 852],
        [360, 740]
    ]) {
        await page.setViewportSize({ width, height });
        const size = await page.evaluate(() => [
            document.documentElement.scrollWidth,
            document.documentElement.scrollHeight
        ]);
        assert.deepEqual(size, [width, height], 'Home must fit one screen');
    }
    const frame = () => page.locator('#machine').evaluate((canvas) => canvas.toDataURL());
    async function still() {
        const before = await frame();
        await page.waitForTimeout(450);
        assert.ok(before === (await frame()), 'Expected a still machine');
    }
    const control = (name) => page.getByRole('button', { name });
    await control('Play example').waitFor();
    await still();
    await control('Next line').click();
    assert.equal(await page.locator('#line').textContent(), 'I paid it.');
    await control('Previous line').click();
    assert.match(await page.locator('#line').textContent(), /^Acme Phone/);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await control('Pause example').waitFor();
    const before = await frame();
    await page.waitForFunction(
        (old) => document.querySelector('#machine').toDataURL() !== old,
        before
    );
    await control('Pause example').click();
    await still();
    await control('Play example').click();
    await control('Pause example').waitFor();
    await page.setViewportSize({ width: 320, height: 360 });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForFunction(
        () => document.querySelector('.stage').getBoundingClientRect().bottom < 0
    );
    await page.waitForTimeout(100);
    await still();
}

try {
    const page = await offlinePage();
    for (const path of pages) await checkPage(page, path);
    checkLinks();
    await checkHome(page);
    const basic = await offlinePage({
        javaScriptEnabled: false,
        viewport: { width: 320, height: 740 }
    });
    await basic.goto(origin);
    await basic.locator('.stage img').waitFor();
    await basic.getByRole('link', { name: 'Get started' }).click();
    await basic.locator('#guides a[aria-current]').waitFor();
    assert.deepEqual(errors, []);
    console.log(
        `${pages.length} pages: layout, links, contrast, copy, drawer, offline requests and Home motion passed.`
    );
} finally {
    await browser.close();
}

// Capture the built companion, never a paired device. All requests terminate in Playwright.
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const web = resolve(import.meta.dirname, '../../apps/web');
const { chromium } = createRequire(join(web, 'package.json'))('@playwright/test');
const origin = 'https://companion.invalid';
const day = '2026-04-14';
const fixtures = {
    hello: { version: 2, fingerprint: 'synthetic', host: 'Studio' },
    settings: { name: 'TARS', zone: 'UTC', model: 'Local', connections: [] },
    history: { messages: [] },
    inbox: {
        items: [
            {
                id: 'memory-example',
                kind: 'approval',
                state: 'pending',
                title: 'Save to Memory?',
                detail: 'I prefer morning meetings.',
                at: `${day}T08:15:00Z`
            }
        ]
    },
    calendar: {
        tasks: [
            ['10:10', 'pick up the prints'],
            ['13:30', 'Order a sketchbook'],
            ['17:00', 'Water the seedlings']
        ].map(([time, title], i) => ({
            id: `example-${i}`,
            enabled: true,
            kind: 'reminder',
            mode: 'notify',
            title,
            prompt: title,
            schedule: `${day}T${time}:00Z`,
            nextRun: `${day}T${time}:00Z`
        }))
    }
};
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
try {
    for (const phone of [true, false]) {
        const page = await browser.newPage({
            viewport: phone ? { width: 390, height: 800 } : { width: 1140, height: 800 },
            deviceScaleFactor: phone ? 2 : 1.5,
            locale: 'en-US',
            timezoneId: 'UTC',
            reducedMotion: 'reduce',
            serviceWorkers: 'block'
        });
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.clock.setFixedTime(new Date(`${day}T10:00:00Z`));
        await page.addInitScript((mobile) => {
            if (mobile) window.__TARS_MOBILE__ = true;
            else
                sessionStorage.setItem(
                    'tars.session',
                    JSON.stringify({ fingerprint: 'synthetic', token: 'fixture', deviceId: 'web' })
                );
        }, phone);
        await page.route('**/*', (route) => {
            const url = new URL(route.request().url());
            if (url.origin === origin && route.request().method() === 'GET') {
                const path = url.pathname;
                if (path === '/' || path.startsWith('/assets/'))
                    return route.fulfill({
                        path: join(web, 'dist', path === '/' ? 'index.html' : path)
                    });
                if (path.startsWith('/v2/') && Object.hasOwn(fixtures, path.slice(4)))
                    return route.fulfill({ json: fixtures[path.slice(4)] });
            }
            errors.push(url.pathname);
            return route.abort();
        });
        await page.goto(origin);
        await page.getByText('Tap to talk').waitFor();
        if (phone) {
            // Wait for the actual silver mark, not just the canvas element or background glow.
            await page.waitForFunction(() => {
                const canvas = document.querySelector('.orb canvas');
                return (
                    canvas?.getContext('2d').getImageData(canvas.width / 2, canvas.height / 2, 1, 1)
                        .data[3] > 240
                );
            });
        } else {
            await page.getByRole('button', { name: 'Calendar', exact: true }).click();
            await page.getByText('Water the seedlings').waitFor();
        }
        await page.getByRole('button', { name: /Save to Memory/ }).waitFor();
        await page.evaluate(() => document.fonts.ready);
        assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth),
            page.viewportSize().width
        );
        assert.deepEqual(errors, []);
        await page.screenshot({
            path: join(
                import.meta.dirname,
                '../public',
                phone ? 'phone-talk.png' : 'web-calendar.png'
            )
        });
        await page.close();
    }
} finally {
    await browser.close();
}

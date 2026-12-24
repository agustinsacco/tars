import { expect, test, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    GatewayServer,
    approvePairing,
    createPairingInvite,
    listGatewayDevices,
    listPendingPairings,
    revokeGatewayDevice
} from '../../../src/gateway/index.js';

const host = 'stark.example.test';
const origin = `https://${host}`;
let home: string;
let gateway: GatewayServer;
let paths: string[];

// Chromium handles the secure origin's cookies. Only the private proxy hop is simulated;
// enrollment, API calls, authorization and storage use the real gateway and web bundle.
test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ context }) => {
    home = mkdtempSync(join(tmpdir(), 'tars-trust-web-'));
    paths = [];
    gateway = new GatewayServer({
        home,
        port: 0,
        allowedHosts: [host],
        hostName: 'Stark',
        webRoot: fileURLToPath(new URL('../dist/', import.meta.url)),
        run: async () => 'ok',
        handle: async (_method, path) => {
            if (path === '/v2/settings') return { name: 'Test assistant', zone: 'UTC' };
            if (path === '/v2/calendar') return { tasks: [], events: [], sources: [] };
            if (path === '/v2/inbox') return { items: [] };
        }
    });
    await gateway.start();
    await context.route(`${origin}/**`, async (route) => {
        const request = route.request();
        const { pathname } = new URL(request.url());
        if (pathname.startsWith('/v2/')) paths.push(`${request.method()} ${pathname}`);
        const headers = await request.allHeaders();
        const response = await route.fetch({
            url: `http://127.0.0.1:${gateway.port}${pathname}`,
            headers: { ...headers, host }
        });
        await route.fulfill({ response });
    });
});
test.afterEach(async ({ context }) => {
    await context.unrouteAll({ behavior: 'wait' });
    await gateway.stop();
    rmSync(home, { recursive: true, force: true });
});

async function pair(page: Page, trusted: boolean) {
    const { code } = createPairingInvite(home);
    await page.goto(origin);
    const optIn = page.getByRole('checkbox', { name: /Trust this device/ });
    await expect(optIn).not.toBeChecked();
    if (trusted) await optIn.check();
    await page.getByLabel('Pairing code').fill(code);
    await page.getByText('Fingerprint matches').click();
    await expect(page.getByText(/Waiting for host approval/)).toBeVisible();
    approvePairing(home, listPendingPairings(home)[0].id);
    await expect(page.getByLabel('Message Test assistant')).toBeVisible();
    return listGatewayDevices(home)[0].id;
}
async function signOut(page: Page) {
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('button', { name: 'Forget this session' }).click();
}

test('default pairing stays in one tab even when trusted sessions are available', async ({
    page,
    context
}) => {
    await pair(page, false);
    expect(await context.cookies(origin)).toEqual([]);
    expect(await page.evaluate(() => sessionStorage.getItem('tars.session'))).toContain(
        'tars_dev_'
    );
    const next = await context.newPage();
    await next.goto(origin);
    await expect(next.getByLabel('Pairing code')).toBeVisible();
});

test('trusted web relaunch validates the HttpOnly cookie before rendering; sign-out revokes and forgets across tabs', async ({
    page,
    context
}) => {
    const id = await pair(page, true);
    const cookies = await context.cookies(origin);
    expect(cookies).toMatchObject([
        { name: '__Host-tars', httpOnly: true, secure: true, sameSite: 'Strict' }
    ]);
    const storage = await page.evaluate(() => [
        document.cookie,
        JSON.stringify(sessionStorage),
        JSON.stringify(localStorage)
    ]);
    expect(storage[0]).toBe('');
    expect(storage[1]).toBe('{}');
    expect(storage[2]).toContain(id);
    expect(storage.join('')).not.toContain(cookies[0].value);
    expect(storage.join('')).not.toContain('tars_dev_');
    const draft = 'Make time for coffee';
    await page.getByLabel('Message Test assistant').fill(draft);
    await expect.poll(() => page.evaluate(() => JSON.stringify(localStorage))).toContain(draft);
    paths.length = 0;
    const next = await context.newPage();
    await next.goto(origin);
    await expect(next.getByLabel('Message Test assistant')).toHaveValue(draft);
    expect(paths.slice(0, 2)).toEqual(['GET /v2/hello', 'GET /v2/session']);
    await next.getByRole('button', { name: 'Stark' }).click();
    await signOut(next);
    await expect(next.getByLabel('Pairing code')).toBeVisible();
    await expect(page.getByLabel('Pairing code')).toBeVisible();
    await expect.poll(() => listGatewayDevices(home)).toEqual([]);
    expect(await context.cookies(origin)).toEqual([]);
    expect(await next.evaluate(() => JSON.stringify(localStorage))).not.toContain(draft);
    await next.reload();
    await expect(next.getByLabel('Pairing code')).toBeVisible();
});

test('host revocation prevents restoration without exposing private data', async ({ page }) => {
    const id = await pair(page, true);
    revokeGatewayDevice(home, id);
    paths.length = 0;
    await page.reload();
    await expect(page.getByLabel('Pairing code')).toBeVisible();
    expect(paths).toContain('GET /v2/session');
    expect(paths).not.toContain('GET /v2/history');
    expect(await page.evaluate(() => localStorage.getItem('tars.trusted'))).toBeNull();
});

test('offline logout locks the app across launches without replaying a revocation', async ({
    page,
    context
}) => {
    await pair(page, true);
    await page.getByRole('button', { name: 'Stark' }).click();
    await context.setOffline(true);
    await signOut(page);
    await expect(page.getByText(/Host sign-out not confirmed/)).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('tars.trusted'))).toBeNull();
    paths.length = 0;
    await context.setOffline(false);
    await page.reload();
    await expect(page.getByLabel('Pairing code')).toBeVisible();
    expect(await context.cookies(origin)).toHaveLength(1);
    expect(paths.every((path) => path === 'GET /v2/hello')).toBe(true);
    expect(listGatewayDevices(home)).toHaveLength(1);
});

test('a mismatched host fingerprint blocks cookie API calls, including logout', async ({
    page
}) => {
    await pair(page, true);
    await page.route('**/v2/hello', (route) =>
        route.fulfill({
            json: {
                version: 2,
                host: 'Stark',
                trustedSessions: true,
                fingerprint: 'NOT-THE-SAME-HOST'
            }
        })
    );
    paths.length = 0;
    await page.reload();
    await expect(page.getByText(/fingerprint changed/)).toBeVisible();
    await page.getByRole('button', { name: 'Forget this session' }).click();
    await expect(page.getByLabel('Pairing code')).toBeVisible();
    expect(paths).toEqual([]);
});

test('a failed restore stays locked without losing trust and retries only the read', async ({
    page
}) => {
    await pair(page, true);
    await page.route('**/v2/session', (route) => route.abort(), { times: 1 });
    paths.length = 0;
    await page.reload();
    await expect(page.getByText('Host unavailable')).toBeVisible();
    await expect(page.getByLabel('Message Test assistant')).toHaveCount(0);
    expect(paths).toEqual(['GET /v2/hello']);
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByLabel('Message Test assistant')).toBeVisible();
    expect(paths.every((path) => path.startsWith('GET ') || path === 'POST /v2/events')).toBe(true);
});

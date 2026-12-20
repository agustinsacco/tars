import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBrowserProxy } from '../../browser/browser-egress.js';
import type * as browserPolicy from '../../browser/browser-policy.js';
import { browserDisplay, openBrowserWindow } from '../../browser/playwright-browser.js';

vi.mock('../../browser/browser-policy.js', async (importOriginal) => ({
    ...(await importOriginal<typeof browserPolicy>()),
    browserStorage: async () => ({
        profile: '/synthetic/profile',
        sandboxHome: '/synthetic/sandbox-home'
    })
}));
vi.mock('../../browser/browser-egress.js', () => ({ startBrowserProxy: vi.fn() }));

afterEach(() => vi.unstubAllEnvs());

describe('Chromium policy integration', () => {
    it('configures a sandboxed persistent context and fences requests without observing credentials', async () => {
        const target = new URL('https://portal.example.com/start');
        const controller = new AbortController();
        const blocked = vi.fn();
        const lost = vi.fn();
        const closeProxy = vi.fn(async () => undefined);
        vi.mocked(startBrowserProxy).mockResolvedValue({
            server: 'http://127.0.0.1:4888',
            username: 'proxy-user',
            password: 'proxy-pass',
            close: closeProxy
        });
        vi.stubEnv('SYNTHETIC_PROVIDER_SECRET', 'NEVER-INHERIT');
        const frame = { url: () => 'https://portal.example.com/' };
        const page = {
            goto: vi.fn(async () => ({})),
            mainFrame: () => frame,
            on: vi.fn(),
            close: vi.fn(async () => undefined)
        };
        const context = {
            pages: () => [page],
            newPage: async () => page,
            close: vi.fn(async () => undefined),
            route: vi.fn(),
            routeWebSocket: vi.fn(),
            on: vi.fn()
        };
        const chromium = {
            executablePath: () => '/synthetic/chromium',
            launchPersistentContext: vi.fn(async (_profile: string, _options: unknown) => context)
        };
        const window = await openBrowserWindow(
            {
                home: '/synthetic/policy',
                target,
                privateTakeover: false,
                signal: controller.signal,
                blocked,
                lost
            },
            async () => chromium
        );
        try {
            expect(startBrowserProxy).toHaveBeenCalledWith(target.hostname);
            const [profile, options] = chromium.launchPersistentContext.mock.calls[0];
            expect(profile).toBe('/synthetic/profile');
            expect(options).toMatchObject({
                channel: 'chromium',
                chromiumSandbox: true,
                headless: true,
                acceptDownloads: false,
                serviceWorkers: 'block',
                env: { HOME: '/synthetic/sandbox-home' },
                proxy: { server: 'http://127.0.0.1:4888', bypass: '<-loopback>' },
                args: expect.arrayContaining([
                    '--disable-quic',
                    '--host-resolver-rules=MAP * ~NOTFOUND',
                    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'
                ])
            });
            expect(JSON.stringify(options)).not.toMatch(
                /remote-debugging-port|NEVER-INHERIT|no-sandbox|ignoreHTTPSErrors|recordVideo|recordHar/
            );
            expect(page.goto).toHaveBeenCalledWith(target.href, {
                waitUntil: 'domcontentloaded',
                timeout: 7_000
            });
            const [, enforcePolicy] = context.route.mock.calls[0];
            const makeRequest = (url: string, method: string, navigation = false) => ({
                request: () => ({
                    url: () => url,
                    method: () => method,
                    isNavigationRequest: () => navigation,
                    frame: () => frame
                }),
                abort: vi.fn(async () => undefined),
                continue: vi.fn(async () => undefined)
            });
            const allowed = makeRequest('https://portal.example.com/stylesheet', 'GET');
            await enforcePolicy(allowed);
            expect(allowed.continue).toHaveBeenCalledTimes(1);
            for (const request of [
                makeRequest('https://portal.example.com/form', 'POST'),
                makeRequest('https://abuse.example.net/', 'GET'),
                makeRequest('https://169.254.169.254/metadata', 'GET'),
                makeRequest('file:///synthetic/private', 'GET')
            ]) {
                await enforcePolicy(request);
                expect(request.abort).toHaveBeenCalledTimes(1);
                expect(request.continue).not.toHaveBeenCalled();
            }
            expect(blocked).not.toHaveBeenCalled();
            const redirect = makeRequest('https://elsewhere.example.net/', 'GET', true);
            await enforcePolicy(redirect);
            expect(redirect.abort).toHaveBeenCalledTimes(1);
            expect(blocked).toHaveBeenCalledTimes(1);
            const [, prohibitWebSocket] = context.routeWebSocket.mock.calls[0];
            const socket = { close: vi.fn(async () => undefined) };
            await prohibitWebSocket(socket);
            expect(socket.close).toHaveBeenCalledTimes(1);
            controller.abort();
        } finally {
            await window.close();
        }
        expect(closeProxy).toHaveBeenCalledTimes(1);
        expect(context.close).toHaveBeenCalledTimes(1);
    });

    it('refuses private takeover over a forwarded or nonexistent display', async () => {
        for (const display of [undefined, 'localhost:10', ':90000000']) {
            vi.stubEnv('DISPLAY', display);
            expect(browserDisplay()).toBeUndefined();
            const load = vi.fn();
            await expect(
                openBrowserWindow(
                    {
                        home: '/synthetic',
                        target: new URL('https://portal.example.com'),
                        privateTakeover: true,
                        signal: new AbortController().signal,
                        blocked: vi.fn(),
                        lost: vi.fn()
                    },
                    load
                )
            ).rejects.toThrow('local display');
            expect(load).not.toHaveBeenCalled();
        }
    });
});

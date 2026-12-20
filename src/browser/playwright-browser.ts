import { constants, lstatSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { type BrowserProxy, startBrowserProxy } from './browser-egress.js';
import { approvedHttpsUrl, browserStorage } from './browser-policy.js';

interface Frame {
    url(): string;
}

interface Request {
    url(): string;
    method(): string;
    isNavigationRequest(): boolean;
    frame(): Frame;
}

interface Page {
    goto(
        url: string,
        options: { waitUntil: 'domcontentloaded'; timeout: number }
    ): Promise<unknown>;
    mainFrame(): Frame;
    on(event: 'framenavigated', listener: (frame: Frame) => void): void;
    on(event: 'requestfailed', listener: (request: Request) => void): void;
    on(event: 'close', listener: () => void): void;
    close(): Promise<void>;
}

interface Context {
    pages(): Page[];
    newPage(): Promise<Page>;
    close(): Promise<void>;
    route(
        pattern: string,
        route: (request: {
            request(): Request;
            abort(): Promise<void>;
            continue(): Promise<void>;
        }) => Promise<void>
    ): Promise<void>;
    routeWebSocket(
        pattern: string,
        route: (socket: { close(): Promise<void> }) => Promise<void>
    ): Promise<void>;
    on(event: 'page', listener: (page: Page) => void): void;
    on(event: 'close', listener: () => void): void;
}

interface Chromium {
    executablePath(): string;
    launchPersistentContext(
        profile: string,
        options: {
            channel: 'chromium';
            chromiumSandbox: true;
            timeout: number;
            headless: boolean;
            acceptDownloads: false;
            serviceWorkers: 'block';
            env: Record<string, string>;
            args: string[];
            proxy: Pick<BrowserProxy, 'server' | 'username' | 'password'> & { bypass: string };
        }
    ): Promise<Context>;
}

export interface BrowserWindow {
    close(): Promise<void>;
}

export interface OpenBrowserWindow {
    home: string;
    target: URL;
    privateTakeover: boolean;
    signal: AbortSignal;
    blocked(): void;
    lost(): void;
}

async function localChromium(): Promise<Chromium> {
    if (
        ['DEBUG', 'PWDEBUG', 'PWDEBUGIMPL', 'PWTEST_UNDER_TEST', 'NODE_DEBUG'].some(
            (key) => process.env[key]
        )
    ) {
        throw new Error('Browser is unavailable with debug logging enabled.');
    }
    // Keep Playwright optional at both runtime and build time; only use its managed Chromium.
    const optionalModule = 'playwright';
    const { chromium } = (await import(optionalModule)) as { chromium: Chromium };
    return chromium;
}

export async function browserAvailable(): Promise<boolean> {
    try {
        const chromium = await localChromium();
        await access(chromium.executablePath(), constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

export function browserDisplay(): Record<string, string> | undefined {
    const { DISPLAY, XAUTHORITY } = process.env;
    // Only a local Unix X11/XWayland display selected by the operator, not a forwarded display.
    const display = DISPLAY?.match(/^:(\d+)(?:\.\d+)?$/);
    if (!DISPLAY || !display) return;
    const authorityPath = XAUTHORITY || join(homedir(), '.Xauthority');
    if (!isAbsolute(authorityPath)) return;
    try {
        const uid = process.getuid?.();
        const socket = lstatSync(`/tmp/.X11-unix/X${display[1]}`);
        const authority = lstatSync(authorityPath);
        if (
            socket.isSocket() &&
            socket.uid === uid &&
            authority.isFile() &&
            authority.uid === uid &&
            (authority.mode & 0o077) === 0
        ) {
            return { DISPLAY, XAUTHORITY: authorityPath };
        }
    } catch {
        // A missing, forwarded or shared display cannot provide private takeover.
    }
}

export async function openBrowserWindow(
    { home, target, privateTakeover, signal, blocked, lost }: OpenBrowserWindow,
    loadChromium = localChromium
): Promise<BrowserWindow> {
    const display = privateTakeover ? browserDisplay() : {};
    if (!display)
        throw new Error('Private takeover requires an operator-configured local display.');
    const chromium = await loadChromium();
    const { profile, sandboxHome } = await browserStorage(home, target.origin);
    signal.throwIfAborted();
    const proxy = await startBrowserProxy(target.hostname);
    let context: Context | undefined;
    let closing: Promise<void> | undefined;
    const close = () => {
        signal.removeEventListener('abort', abort);
        // Cut live tunnels first, even while Chromium is still opening or closing.
        return (closing ??= Promise.all([proxy.close(), context?.close()]).then(() => undefined));
    };
    const abort = () => {
        void close().catch(() => undefined);
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
        signal.throwIfAborted();
        context = await chromium.launchPersistentContext(profile, {
            channel: 'chromium',
            chromiumSandbox: true,
            timeout: 8_000,
            headless: !privateTakeover,
            acceptDownloads: false,
            serviceWorkers: 'block',
            env: { HOME: sandboxHome, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ...display },
            args: [
                '--host-resolver-rules=MAP * ~NOTFOUND',
                '--disable-quic',
                '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
                '--disable-breakpad',
                '--disable-crash-reporter',
                '--ozone-platform=x11'
            ],
            proxy: {
                server: proxy.server,
                username: proxy.username,
                password: proxy.password,
                bypass: '<-loopback>'
            }
        });
        if (signal.aborted) {
            await context.close();
            signal.throwIfAborted();
        }
        const allowed = (url: string) => approvedHttpsUrl(url)?.origin === target.origin;
        let page = context.pages()[0];
        const isMainNavigation = (request: Request): boolean => {
            try {
                return request.isNavigationRequest() && request.frame() === page?.mainFrame();
            } catch {
                // A popup or a newly created iframe may not have a frame yet.
                return false;
            }
        };
        await context.route('**/*', async (route) => {
            const request = route.request();
            const read = ['GET', 'HEAD'].includes(request.method());
            const permitted = allowed(request.url()) && (privateTakeover || read);
            if (signal.aborted || !permitted) {
                // Disallowed subresources do not close the session; top-level navigation does.
                if (!signal.aborted && !permitted && isMainNavigation(request)) blocked();
                await route.abort().catch(() => undefined);
            } else {
                await route.continue().catch(() => undefined);
            }
        });
        await context.routeWebSocket('**/*', async (socket) => {
            await socket.close().catch(() => undefined);
        });
        if (!page) page = await context.newPage();
        context.on('page', (extra) => {
            void extra.close().catch(() => undefined);
        });
        await Promise.all(
            context
                .pages()
                .filter((extra) => extra !== page)
                .map((extra) => extra.close())
        );
        context.on('close', lost);
        page.on('close', lost);
        page.on('framenavigated', (frame) => {
            if (
                frame === page.mainFrame() &&
                frame.url() !== 'about:blank' &&
                !allowed(frame.url())
            )
                blocked();
        });
        page.on('requestfailed', (request) => {
            if (isMainNavigation(request)) blocked();
        });
        // Never read the window's contents, title, auth state, or current URL for takeover/resume.
        try {
            const response = await page.goto(target.href, {
                waitUntil: 'domcontentloaded',
                timeout: 7_000
            });
            if (!response) blocked();
        } catch {
            if (!signal.aborted) blocked();
            throw new Error('Browser navigation did not complete.');
        }
        signal.throwIfAborted();
        return { close };
    } catch {
        await close().catch(() => undefined);
        throw new Error(
            'Browser could not open the approved site. Check the local Chromium setup and site policy.'
        );
    }
}

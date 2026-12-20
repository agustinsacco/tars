import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleBrowser, isolatedBrowserSocket } from '../../browser/browser-handler.js';
import { parseBrowserStatus } from '../../browser/browser-protocol.js';
import { startBrowserService } from '../../browser/browser-service.js';

const path = '/v2/browser';
const linuxOperator = process.platform === 'linux' && Boolean(process.getuid?.());
const redacted = { url: '', title: '' };

function localRequest(
    socketPath: string,
    method: string,
    route: string,
    text?: string,
    contentType = 'application/json'
): Promise<{ status: number; body: unknown }> {
    return new Promise((resolve, reject) => {
        const req = request(
            { socketPath, method, path: route, headers: { 'Content-Type': contentType } },
            (response) => {
                response.setEncoding('utf8');
                let body = '';
                response.on('data', (chunk) => {
                    body += chunk;
                });
                response.on('end', () =>
                    resolve({ status: response.statusCode ?? 0, body: JSON.parse(body) })
                );
                response.on('error', reject);
            }
        );
        req.on('error', reject);
        req.end(text);
    });
}

afterEach(() => vi.unstubAllEnvs());

describe('browser service gateway boundary', () => {
    it('defaults off and rejects unsupported methods, paths, credentials and observation actions', async () => {
        vi.stubEnv('TARS_BROWSER_SOCKET', undefined);
        expect(await handleBrowser('/ignored', 'GET', path, undefined)).toEqual({
            state: 'disabled',
            ...redacted
        });
        await expect(
            handleBrowser('/ignored', 'POST', path, {
                action: 'start',
                url: 'https://portal.example.com'
            })
        ).rejects.toThrow('separately owned');
        for (const body of [
            { action: 'inspect' },
            { action: 'screenshot' },
            { action: 'resume', url: 'https://portal.example.com' },
            { action: 'start', url: 'https://portal.example.com/?token=SYNTHETIC' },
            { action: 'start', url: 'https://portal.example.com/#SYNTHETIC' },
            { action: 'start', url: 'https://beef:secret@portal.example.com' },
            { action: 'start', url: 'https://portal.example.com', display: ':42' }
        ])
            await expect(handleBrowser('/ignored', 'POST', path, body)).rejects.toThrow();
        await expect(handleBrowser('/ignored', 'DELETE', path, undefined)).rejects.toThrow();
        await expect(
            handleBrowser('/ignored', 'GET', `${path}/profile`, undefined)
        ).rejects.toThrow();
    });

    it('redacts any response details during private takeover and never returns page metadata', () => {
        const url = 'https://portal.example.com';
        expect(
            parseBrowserStatus({
                state: 'paused',
                url: `${url}?token=SYNTHETIC`,
                title: 'SYNTHETIC',
                extra: 'SYNTHETIC'
            })
        ).toEqual({ state: 'paused', ...redacted });
        expect(
            parseBrowserStatus({
                state: 'running',
                url,
                title: 'portal.example.com',
                extra: 'SYNTHETIC'
            })
        ).toEqual({ state: 'running', url, title: 'portal.example.com' });
        expect(() =>
            parseBrowserStatus({
                state: 'running',
                url: `${url}/login`,
                title: 'portal.example.com'
            })
        ).toThrow('invalid status');
        expect(() => parseBrowserStatus({ state: 'running', url, title: 'SYNTHETIC' })).toThrow(
            'invalid status'
        );
    });

    it.skipIf(!linuxOperator)(
        'trusts a distinct socket owner only along protected ancestors',
        async () => {
            const gateway = process.getuid!();
            const browser = gateway + 1;
            const socket = '/run/tars-browser/browser.sock';
            const info = (uid: number, mode: number, socket = false) => ({
                uid,
                mode,
                isDirectory: () => !socket,
                isSocket: () => socket
            });
            const metadata = new Map([
                [socket, info(browser, 0o660, true)],
                ['/run/tars-browser', info(browser, 0o750)],
                ['/run', info(0, 0o755)],
                ['/', info(0, 0o755)]
            ]);
            const inspect = async (path: string) => metadata.get(path)!;
            expect(await isolatedBrowserSocket(socket, inspect)).toBe(true);
            metadata.set('/run/tars-browser', info(gateway, 0o750));
            expect(await isolatedBrowserSocket(socket, inspect)).toBe(false);
            metadata.set('/run/tars-browser', info(browser, 0o770));
            expect(await isolatedBrowserSocket(socket, inspect)).toBe(false);
            metadata.set('/run/tars-browser', info(browser, 0o750));
            metadata.set(socket, info(browser, 0o666, true));
            expect(await isolatedBrowserSocket(socket, inspect)).toBe(false);
        }
    );

    it.skipIf(!linuxOperator)(
        'binds only a protected local socket and rejects same-UID, symlink and regular endpoints in the gateway',
        async () => {
            const root = await mkdtemp(join(tmpdir(), 'tars-browser-service-'));
            const socket = join(root, 'browser.sock');
            try {
                await chmod(root, 0o777);
                await expect(startBrowserService(socket, root)).rejects.toThrow('socket directory');
                await chmod(root, 0o750);
                const service = await startBrowserService(socket, root);
                try {
                    expect(await isolatedBrowserSocket(socket)).toBe(false);
                    const symlinkPath = join(root, 'linked.sock');
                    await symlink(socket, symlinkPath);
                    expect(await isolatedBrowserSocket(symlinkPath)).toBe(false);
                    const regular = join(root, 'regular.sock');
                    await writeFile(regular, 'not a socket', { mode: 0o660 });
                    expect(await isolatedBrowserSocket(regular)).toBe(false);
                    vi.stubEnv('TARS_BROWSER_SOCKET', socket);
                    expect(await handleBrowser('/ignored', 'GET', path, undefined)).toEqual({
                        state: 'unavailable',
                        ...redacted
                    });
                    expect(await localRequest(socket, 'GET', path)).toEqual({
                        status: 200,
                        body: { state: 'disabled', ...redacted }
                    });
                    for (const result of [
                        await localRequest(socket, 'GET', `${path}/cookies`),
                        await localRequest(socket, 'POST', path, '{SYNTHETIC-SECRET}'),
                        await localRequest(
                            socket,
                            'POST',
                            path,
                            JSON.stringify({ action: 'start', url: 'https://portal.example.com' })
                        ),
                        await localRequest(
                            socket,
                            'POST',
                            path,
                            JSON.stringify({ action: 'stop' }),
                            'text/plain'
                        )
                    ])
                        expect(result).toEqual({
                            status: 400,
                            body: { error: 'Browser request rejected.' }
                        });
                } finally {
                    await service.close();
                }
            } finally {
                await rm(root, { recursive: true, force: true });
            }
        }
    );
});

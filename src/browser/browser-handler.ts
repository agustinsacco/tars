import { type Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { request } from 'node:http';
import { dirname, isAbsolute, normalize } from 'node:path';
import {
    BROWSER_MESSAGE_BYTES,
    BROWSER_PATH,
    type BrowserCommand,
    parseBrowserRequest,
    parseBrowserStatus
} from './browser-protocol.js';
import { browserStatus, type BrowserStatus } from './browser-session.js';

type InspectSocketPath = (
    path: string
) => Promise<Pick<Stats, 'uid' | 'mode' | 'isDirectory' | 'isSocket'>>;

export async function isolatedBrowserSocket(
    socket: string,
    inspect: InspectSocketPath = lstat
): Promise<boolean> {
    const gatewayUid = process.getuid?.();
    if (
        process.platform !== 'linux' ||
        !gatewayUid ||
        !isAbsolute(socket) ||
        normalize(socket) !== socket ||
        Buffer.byteLength(socket) > 107
    )
        return false;
    try {
        const endpoint = await inspect(socket);
        if (
            !endpoint.isSocket() ||
            !endpoint.uid ||
            endpoint.uid === gatewayUid ||
            (endpoint.mode & 0o777) !== 0o660
        )
            return false;
        // No ancestor may be writable or replaceable by the gateway account.
        let directory = dirname(socket);
        while (true) {
            const entry = await inspect(directory);
            if (
                !entry.isDirectory() ||
                (entry.uid !== 0 && entry.uid !== endpoint.uid) ||
                (entry.mode & 0o022) !== 0
            )
                return false;
            const parent = dirname(directory);
            if (parent === directory) return true;
            directory = parent;
        }
    } catch {
        return false;
    }
}

async function requestBrowser(
    socketPath: string,
    command: BrowserCommand | undefined
): Promise<BrowserStatus> {
    const body = command ? JSON.stringify(command) : '';
    const payload = await new Promise<string>((resolve, reject) => {
        const req = request(
            {
                socketPath,
                path: BROWSER_PATH,
                method: command ? 'POST' : 'GET',
                agent: false,
                signal: AbortSignal.timeout(25_000),
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body)
                }
            },
            (response) => {
                response.on('error', reject);
                if (response.statusCode !== 200) {
                    response.destroy();
                    reject(new Error('Browser action was denied by the local browser service.'));
                    return;
                }
                let bytes = 0;
                const chunks: Buffer[] = [];
                response.on('data', (chunk: Buffer) => {
                    bytes += chunk.length;
                    if (bytes > BROWSER_MESSAGE_BYTES)
                        response.destroy(new Error('Invalid browser response.'));
                    else chunks.push(chunk);
                });
                response.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            }
        );
        req.once('error', reject);
        req.end(body);
    });
    return parseBrowserStatus(JSON.parse(payload));
}

// The parent gateway authenticates the caller; neither it nor its agent tools load the browser.
export async function handleBrowser(
    _home: string,
    method: string,
    path: string,
    body: unknown
): Promise<BrowserStatus> {
    const command = parseBrowserRequest(method, path, body);
    const socket = process.env.TARS_BROWSER_SOCKET;
    if (!socket || !(await isolatedBrowserSocket(socket))) {
        if (!command || command.action === 'stop')
            return browserStatus(socket ? 'unavailable' : 'disabled');
        throw new Error('Browser requires a separately owned local service socket.');
    }
    try {
        return await requestBrowser(socket, command);
    } catch {
        if (!command || command.action === 'stop') return browserStatus('unavailable');
        throw new Error('The local browser service denied the action or is unavailable.');
    }
}

export async function stopBrowser(home: string): Promise<void> {
    await handleBrowser(home, 'POST', BROWSER_PATH, { action: 'stop' });
}

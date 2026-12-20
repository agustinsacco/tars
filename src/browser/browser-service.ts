import { chmod, lstat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BROWSER_MESSAGE_BYTES, parseBrowserRequest } from './browser-protocol.js';
import { handleLocalBrowser, stopLocalBrowser } from './local-browser.js';

async function readBody(request: IncomingMessage): Promise<unknown> {
    let bytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of request as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        if (bytes > BROWSER_MESSAGE_BYTES) throw new Error('Browser request too large.');
        chunks.push(chunk);
    }
    return bytes ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
}

function send(response: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    response
        .writeHead(status, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'Cache-Control': 'no-store'
        })
        .end(body);
}

export async function startBrowserService(
    socket: string,
    policyHome: string
): Promise<{ close(): Promise<void> }> {
    const uid = process.getuid?.();
    if (
        process.platform !== 'linux' ||
        !uid ||
        !isAbsolute(socket) ||
        normalize(socket) !== socket ||
        Buffer.byteLength(socket) > 107 ||
        !isAbsolute(policyHome)
    ) {
        throw new Error(
            'Browser service requires a dedicated non-root Linux account and absolute paths.'
        );
    }
    const runtimeDirectory = await lstat(dirname(socket));
    if (
        !runtimeDirectory.isDirectory() ||
        runtimeDirectory.uid !== uid ||
        (runtimeDirectory.mode & 0o027) !== 0
    ) {
        throw new Error(
            'Browser socket directory must be owned by the browser service and inaccessible to other users.'
        );
    }
    let closing: Promise<void> | undefined;
    const lifetime = new AbortController();
    const server = createServer(
        {
            maxHeaderSize: BROWSER_MESSAGE_BYTES,
            headersTimeout: 5_000,
            requestTimeout: 5_000,
            connectionsCheckingInterval: 1_000
        },
        (request, response) => {
            void (async () => {
                try {
                    if (
                        closing ||
                        (request.method === 'POST' &&
                            request.headers['content-type'] !== 'application/json')
                    )
                        throw new Error();
                    const command = parseBrowserRequest(
                        request.method ?? '',
                        request.url ?? '',
                        await readBody(request)
                    );
                    if (closing) throw new Error();
                    send(
                        response,
                        200,
                        await handleLocalBrowser(policyHome, command, lifetime.signal)
                    );
                } catch {
                    if (!response.destroyed)
                        send(response, 400, { error: 'Browser request rejected.' });
                }
            })();
        }
    );
    server.maxConnections = 16;
    server.setTimeout(20_000, (connection) => connection.destroy());
    const close = () =>
        (closing ??= (async () => {
            lifetime.abort();
            const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
            server.closeAllConnections();
            await stopLocalBrowser(policyHome);
            await stopped;
        })());
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socket, () => {
            server.off('error', reject);
            resolve();
        });
    });
    try {
        await chmod(socket, 0o660);
    } catch (error) {
        await close();
        throw error;
    }
    return { close };
}

async function main(): Promise<void> {
    const socket = process.env.TARS_BROWSER_SOCKET;
    if (!socket) throw new Error('Set TARS_BROWSER_SOCKET before starting the browser service.');
    process.umask(0o077);
    const service = await startBrowserService(socket, join(homedir(), '.config', 'tars-browser'));
    const shutdown = () => {
        void service.close().catch(() => {
            process.exitCode = 1;
        });
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    void main().catch(() => {
        console.error(
            'Browser service could not open its private local socket. Check operator setup.'
        );
        process.exitCode = 1;
    });
}

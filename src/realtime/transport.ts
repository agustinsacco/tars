import { lstatSync } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import WebSocket from 'ws';

// The engine listens on loopback in its *own* network namespace. Only accept the
// owner-only bridge. Never send speech to whoever happens to own a local TCP port.
function socketPath(home: string) {
    const dir = join(home, 'data', 'gateway', 'duplex');
    const path = join(dir, 'engine.sock');
    if (!process.getuid || !/^\/[a-zA-Z0-9_./-]+$/.test(path) || path.length > 107)
        throw Error('Invalid duplex socket');
    for (const entry of [dir, path]) {
        const stat = lstatSync(entry);
        if (
            stat.uid !== process.getuid() ||
            (stat.mode & 0o077) !== 0 ||
            !(entry === dir ? stat.isDirectory() : stat.isSocket())
        )
            throw Error('Unsafe duplex socket');
    }
    return path;
}
export function engineInfo(home: string, signal: AbortSignal): Promise<Response> {
    return new Promise((resolve, reject) => {
        const req = get(
            {
                socketPath: socketPath(home),
                path: '/duplex/v1/info',
                headers: { Host: '127.0.0.1:17851' },
                signal,
                agent: false
            },
            (res) => {
                if (res.statusCode !== 200) {
                    res.destroy();
                    reject(Error('Engine unavailable'));
                    return;
                }
                resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>));
            }
        );
        req.on('error', reject);
    });
}
export function engineSocket(home: string) {
    return new WebSocket(`ws+unix://${socketPath(home)}:/duplex/v1/session`, {
        headers: { Host: '127.0.0.1:17851' },
        followRedirects: false,
        perMessageDeflate: false,
        maxPayload: 65536,
        handshakeTimeout: 3000
    });
}

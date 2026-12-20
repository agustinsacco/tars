import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { BlockList, connect, isIPv4, type AddressInfo, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';

const nonPublic = new BlockList();
for (const [address, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['168.63.129.16', 32], // Azure platform virtual address
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 3]
] as const)
    nonPublic.addSubnet(address, prefix);

export function isPublicBrowserAddress(address: string): boolean {
    // The browser proxy currently only supports IPv4; no IPv6 or mapped address is ever dialed.
    if (!isIPv4(address) || nonPublic.check(address)) return false;
    const local = new BlockList();
    for (const entries of Object.values(networkInterfaces())) {
        for (const iface of entries ?? []) {
            if (iface.family !== 'IPv4') continue;
            const prefix = Number(iface.cidr?.split('/')[1] ?? 32);
            local.addSubnet(iface.address, prefix);
        }
    }
    return !local.check(address);
}

export interface BrowserProxy {
    server: string;
    username: string;
    password: string;
    close(): Promise<void>;
}

type ResolveIpv4 = (host: string) => Promise<readonly { address: string }[]>;

const resolveIpv4: ResolveIpv4 = (host) => lookup(host, { all: true, family: 4 });

export async function startBrowserProxy(
    hostname: string,
    resolve: ResolveIpv4 = resolveIpv4,
    dial: (address: string) => Socket = (address) =>
        connect({ host: address, port: 443, family: 4 })
): Promise<BrowserProxy> {
    const username = 'tars';
    const password = randomBytes(32).toString('base64url');
    const expected = Buffer.from(
        `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
    );
    const authority = `${hostname}:443`;
    const clients = new Set<Socket>();
    let closed = false;
    let closing: Promise<void> | undefined;
    const server = createServer(
        { maxHeaderSize: 4096, headersTimeout: 4_000, requestTimeout: 4_000 },
        (_request, response) => {
            response.writeHead(403, { Connection: 'close' }).end();
        }
    );
    server.on('connection', (socket: Socket) => {
        if (closed || clients.size >= 32) {
            socket.destroy();
            return;
        }
        clients.add(socket);
        socket.once('close', () => clients.delete(socket));
        socket.on('error', () => socket.destroy());
        socket.setTimeout(8_000, () => socket.destroy());
    });
    server.on('connect', (request, socket: Socket, head) => {
        const actual = Buffer.from(request.headers['proxy-authorization'] ?? '');
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
            socket.end(
                'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Tars browser"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
            );
            return;
        }
        if (closed || request.url?.toLowerCase() !== authority) {
            socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
            return;
        }
        void (async () => {
            try {
                const addresses = await resolve(hostname);
                if (closed || socket.destroyed) return;
                if (
                    !addresses.length ||
                    addresses.some(({ address }) => !isPublicBrowserAddress(address))
                ) {
                    socket.end(
                        'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
                    );
                    return;
                }
                // Connect to the checked address itself, never resolve the host a second time.
                const upstream = dial(addresses[0].address);
                socket.once('close', () => upstream.destroy());
                upstream.once('close', () => socket.destroy());
                upstream.on('error', () => socket.destroy());
                upstream.once('connect', () => {
                    if (closed || socket.destroyed) {
                        upstream.destroy();
                        return;
                    }
                    socket.setTimeout(60_000);
                    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                    if (head.length) upstream.write(head);
                    upstream.pipe(socket).pipe(upstream);
                });
            } catch {
                if (!socket.destroyed)
                    socket.end(
                        'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
                    );
            }
        })();
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });
    return {
        server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        username,
        password,
        close() {
            closed = true;
            for (const socket of clients) socket.destroy();
            return (closing ??= new Promise<void>((resolve) => server.close(() => resolve())));
        }
    };
}

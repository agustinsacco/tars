import { once } from 'node:events';
import { connect, createServer, type AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
    isPublicBrowserAddress,
    startBrowserProxy,
    type BrowserProxy
} from '../../browser/browser-egress.js';

function request(
    proxy: BrowserProxy,
    authority: string,
    options: { authenticate?: boolean; method?: string; tail?: string; finish?: string } = {}
): Promise<string> {
    const { authenticate = true, method = 'CONNECT', tail = '', finish = '\r\n\r\n' } = options;
    const port = Number(new URL(proxy.server).port);
    const credentials = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
    return new Promise((resolve, reject) => {
        const socket = connect(port, '127.0.0.1');
        socket.setTimeout(1_000, () => socket.destroy(new Error('Proxy test timed out')));
        socket.on('error', reject);
        socket.once('connect', () => {
            socket.write(
                `${method} ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authenticate ? `Proxy-Authorization: Basic ${credentials}\r\n` : ''}\r\n${tail}`
            );
        });
        let response = '';
        socket.on('data', (data) => {
            response += data.toString();
            if (response.includes(finish)) {
                socket.destroy();
                resolve(response);
            }
        });
        socket.once('end', () => resolve(response));
    });
}

describe('browser outbound scope', () => {
    it.each([
        '127.0.0.1',
        '10.1.2.3',
        '169.254.169.254',
        '100.100.100.200',
        '168.63.129.16',
        '172.31.0.1',
        '192.168.1.1',
        '192.0.0.192',
        '192.0.2.1',
        '198.19.1.2',
        '203.0.113.3',
        '224.0.0.1',
        '255.255.255.255',
        '0.1.2.3',
        '::1',
        '::ffff:127.0.0.1',
        'fd00:ec2::254',
        '2001:4860:4860::8888'
    ])('never dials %s', (address) => {
        expect(isPublicBrowserAddress(address)).toBe(false);
    });

    it('rejects unauthenticated, off-origin, cleartext, and metadata paths before resolution', async () => {
        const resolve = vi.fn(async () => [{ address: '8.8.8.8' }]);
        const dial = vi.fn(() => {
            throw new Error('Unexpected dial');
        });
        const proxy = await startBrowserProxy('portal.example.com', resolve, dial);
        try {
            expect(
                await request(proxy, 'portal.example.com:443', { authenticate: false })
            ).toContain(' 407 ');
            for (const authority of [
                'evil.example.com:443',
                'portal.example.com:8443',
                '169.254.169.254:443',
                '127.0.0.1:443',
                'portal.example.com.evil.example:443'
            ]) {
                expect(await request(proxy, authority)).toContain(' 403 ');
            }
            expect(await request(proxy, 'http://127.0.0.1/hello', { method: 'GET' })).toContain(
                ' 403 '
            );
            expect(resolve).not.toHaveBeenCalled();
            expect(dial).not.toHaveBeenCalled();
        } finally {
            await proxy.close();
        }
    });

    it('pins a checked address per tunnel and blocks rebinding or a mixed DNS answer', async () => {
        const fixture = createServer((socket) =>
            socket.once('data', (data) => socket.end(`fixture:${data.toString()}`))
        );
        fixture.listen(0, '127.0.0.1');
        await once(fixture, 'listening');
        const resolve = vi
            .fn<() => Promise<{ address: string }[]>>()
            .mockResolvedValueOnce([{ address: '8.8.8.8' }])
            .mockResolvedValueOnce([{ address: '127.0.0.1' }])
            .mockResolvedValueOnce([{ address: '8.8.8.8' }, { address: '169.254.169.254' }]);
        const dial = vi.fn((_address: string) =>
            connect((fixture.address() as AddressInfo).port, '127.0.0.1')
        );
        const proxy = await startBrowserProxy('portal.example.com', resolve, dial);
        try {
            const reply = await request(proxy, 'portal.example.com:443', {
                tail: 'synthetic',
                finish: 'fixture:synthetic'
            });
            expect(reply).toContain('200 Connection Established');
            expect(reply).toContain('fixture:synthetic');
            expect(await request(proxy, 'portal.example.com:443')).toContain(' 403 ');
            expect(await request(proxy, 'portal.example.com:443')).toContain(' 403 ');
            expect(resolve.mock.calls).toEqual([
                ['portal.example.com'],
                ['portal.example.com'],
                ['portal.example.com']
            ]);
            expect(dial.mock.calls).toEqual([['8.8.8.8']]);
        } finally {
            await proxy.close();
            await new Promise<void>((resolve) => fixture.close(() => resolve()));
        }
    });

    it('does not dial if a session is closed before DNS returns', async () => {
        let resolved!: (addresses: { address: string }[]) => void;
        let started!: () => void;
        const resolving = new Promise<void>((resolve) => {
            started = resolve;
        });
        const resolve = () =>
            new Promise<{ address: string }[]>((resolve) => {
                resolved = resolve;
                started();
            });
        const dial = vi.fn(() => {
            throw new Error('Unexpected dial');
        });
        const proxy = await startBrowserProxy('portal.example.com', resolve, dial);
        const pending = request(proxy, 'portal.example.com:443');
        await resolving;
        await proxy.close();
        resolved([{ address: '8.8.8.8' }]);
        expect(await pending).toBe('');
        expect(dial).not.toHaveBeenCalled();
    });
});

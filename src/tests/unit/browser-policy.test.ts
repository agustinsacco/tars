import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    approvedHttpsUrl,
    browserStorage,
    readBrowserOrigins
} from '../../browser/browser-policy.js';

const linuxOperator = process.platform === 'linux' && Boolean(process.getuid?.());
let root: string;
let home: string;
let policy: string;

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'tars-browser-policy-'));
    home = join(root, '.tars');
    await mkdir(home, { mode: 0o700 });
    policy = join(home, 'browser.json');
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

describe('operator browser policy', () => {
    it.each([
        'file:///etc/passwd',
        'http://portal.example.com',
        'https://127.0.0.1',
        'https://0x7F000001',
        'https://[::ffff:127.0.0.1]',
        'https://localhost',
        'https://secret.local',
        'https://host.home.arpa',
        'https://portal.example.com:8443',
        'https://portal.example.com.',
        'https://a:secret@portal.example.com',
        'https:\\portal.example.com',
        '//portal.example.com',
        'https://portal.example.com\\@elsewhere.net',
        'https://@portal.example.com'
    ])('rejects disallowed input %s', (url) => {
        expect(approvedHttpsUrl(url)).toBeUndefined();
    });

    it('canonicalizes valid HTTPS URLs without broadening the origin', () => {
        expect(approvedHttpsUrl('https://PORTAL.example.com:443/office')?.origin).toBe(
            'https://portal.example.com'
        );
        expect(approvedHttpsUrl('https://portal.example.com.evil.net/')?.origin).not.toBe(
            'https://portal.example.com'
        );
    });

    it.skipIf(!linuxOperator)(
        'is default off and accepts only a canonical, owner-approved exact origin',
        async () => {
            expect(await readBrowserOrigins(home)).toEqual(new Set());
            const write = (data: unknown) =>
                writeFile(policy, JSON.stringify(data), { mode: 0o600 });
            await write({ enabled: false, origins: ['https://portal.example.com'] });
            expect(await readBrowserOrigins(home)).toEqual(new Set());
            for (const invalid of [
                ['https://*.example.com'],
                ['https://portal.example.com/'],
                ['https://portal.example.com:443'],
                [],
                ['https://PORTAL.example.com']
            ]) {
                await write({ enabled: true, origins: invalid });
                await expect(readBrowserOrigins(home)).rejects.toThrow(
                    'exact approved HTTPS origins'
                );
            }
            await write({ enabled: true, origins: ['https://portal.example.com'] });
            expect(await readBrowserOrigins(home)).toEqual(new Set(['https://portal.example.com']));
            await chmod(policy, 0o644);
            await expect(readBrowserOrigins(home)).rejects.toThrow('owner-only regular file');
        }
    );

    it.skipIf(!linuxOperator)(
        'does not use a symlink as policy or reveal malformed policy content',
        async () => {
            const unrelated = join(root, 'unrelated');
            await writeFile(unrelated, 'SYNTHETIC-SECRET', { mode: 0o600 });
            await symlink(unrelated, policy);
            await expect(readBrowserOrigins(home)).rejects.toThrow('could not be opened safely');
            await rm(policy);
            await writeFile(policy, '{SYNTHETIC-SECRET}', { mode: 0o600 });
            await expect(readBrowserOrigins(home)).rejects.not.toThrow('SYNTHETIC-SECRET');
            expect(await readFile(unrelated, 'utf8')).toBe('SYNTHETIC-SECRET');
        }
    );

    it.skipIf(!linuxOperator)(
        'keeps stable private profile directories outside brain exports and isolates origins',
        async () => {
            const origin = 'https://portal.example.com';
            const storage = await browserStorage(home, origin, root);
            expect(await browserStorage(home, origin, root)).toEqual(storage);
            const other = await browserStorage(home, 'https://different.example.com', root);
            expect(other.profile).not.toBe(storage.profile);
            expect(storage.profile.startsWith(`${home}/`)).toBe(false);
            for (const dir of [storage.profile, storage.sandboxHome, other.profile]) {
                expect((await stat(dir)).mode & 0o777).toBe(0o700);
            }
            await expect(browserStorage(root, origin, root)).rejects.toThrow(
                'inside the Tars home'
            );
            await rm(storage.profile, { recursive: true });
            await symlink(other.profile, storage.profile);
            await expect(browserStorage(home, origin, root)).rejects.toThrow('without symlinks');
        }
    );
});

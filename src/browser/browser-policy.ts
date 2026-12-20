import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

const MAX_POLICY_BYTES = 4096;

export function approvedHttpsUrl(value: string): URL | undefined {
    if (!value || value.length > 2048 || /[\\\s]/u.test(value)) return;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return;
    }
    const labels = url.hostname.split('.');
    const authority = value.slice('https://'.length).split(/[/?#]/u, 1)[0];
    if (
        url.protocol !== 'https:' ||
        url.port ||
        url.username ||
        url.password ||
        authority.includes('@') ||
        !/^https:\/\//iu.test(value) ||
        labels.length < 2 ||
        labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label)) ||
        !/^[a-z]/u.test(labels.at(-1) ?? '') ||
        ['local', 'localhost', 'internal', 'test', 'invalid', 'example', 'onion', 'arpa'].includes(
            labels.at(-1) ?? ''
        )
    )
        return;
    return url;
}

export async function readBrowserOrigins(home: string): Promise<ReadonlySet<string>> {
    const uid = process.getuid?.();
    if (process.platform !== 'linux' || uid === undefined || uid === 0) return new Set();
    const directory = await lstat(home);
    if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o022) !== 0) {
        throw new Error('Browser configuration requires a private operator-owned Tars home.');
    }
    let file;
    try {
        file = await open(
            join(home, 'browser.json'),
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        );
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
        throw new Error('Browser configuration could not be opened safely.');
    }
    try {
        const stat = await file.stat();
        if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.uid !== uid ||
            (stat.mode & 0o077) !== 0 ||
            stat.size > MAX_POLICY_BYTES
        ) {
            throw new Error('Browser configuration must be an owner-only regular file.');
        }
        const bytes = Buffer.alloc(MAX_POLICY_BYTES + 1);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        const origins = new Set<string>();
        try {
            if (bytesRead === bytes.length) throw new Error();
            const parsed: unknown = JSON.parse(bytes.toString('utf8', 0, bytesRead));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
            const policy = parsed as Record<string, unknown>;
            if (Object.keys(policy).some((key) => key !== 'enabled' && key !== 'origins'))
                throw new Error();
            if (policy.enabled === false) return origins;
            if (
                policy.enabled !== true ||
                !Array.isArray(policy.origins) ||
                !policy.origins.length ||
                policy.origins.length > 16
            )
                throw new Error();
            for (const value of policy.origins) {
                if (typeof value !== 'string') throw new Error();
                const url = approvedHttpsUrl(value);
                if (!url || value !== url.origin) throw new Error();
                origins.add(url.origin);
            }
            return origins;
        } catch {
            throw new Error(
                'Browser configuration must contain enabled and exact approved HTTPS origins.'
            );
        }
    } finally {
        await file.close();
    }
}

function hash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

async function privateDirectory(dir: string, privateMode: boolean): Promise<void> {
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
    });
    const info = await lstat(dir);
    if (
        !info.isDirectory() ||
        info.uid !== process.getuid?.() ||
        (info.mode & (privateMode ? 0o077 : 0o022)) !== 0
    ) {
        throw new Error('Browser storage must be in an owner-only directory without symlinks.');
    }
}

// Dedicated state leaves the Tars home entirely so brain export cannot pick up browser data.
export async function browserStorage(
    home: string,
    origin: string,
    ownerHome = homedir()
): Promise<{ profile: string; sandboxHome: string }> {
    const owner = await realpath(ownerHome);
    const root = join(owner, '.local', 'state', 'tars-browser');
    const fromHome = relative(home, root);
    if (
        !fromHome ||
        (!isAbsolute(fromHome) && fromHome !== '..' && !fromHome.startsWith(`..${sep}`))
    ) {
        throw new Error('Browser storage cannot be nested inside the Tars home.');
    }
    await privateDirectory(owner, false);
    await privateDirectory(join(owner, '.local'), false);
    await privateDirectory(join(owner, '.local', 'state'), false);
    await privateDirectory(root, true);
    const homeDir = join(root, hash(home));
    const siteDir = join(homeDir, hash(origin));
    await privateDirectory(homeDir, true);
    await privateDirectory(siteDir, true);
    const profile = join(siteDir, 'profile');
    const sandboxHome = join(siteDir, 'home');
    await privateDirectory(profile, true);
    await privateDirectory(sandboxHome, true);
    return { profile, sandboxHome };
}

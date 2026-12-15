import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];
const versions = {
    'brace-expansion': ['5.0.9', '5.0.12'],
    protobufjs: ['7.6.5', '7.6.6'],
    undici: ['8.9.0', '8.12.4'],
    minimatch: ['10.2.5', '11.0.13'],
    'cross-spawn': ['7.0.6', '7.1.2'],
    ws: ['8.21.0', '8.23.2']
};
const script = pathToFileURL(path.resolve('scripts/enforce-patched-transitives.mjs')).href;

function writePackage(directory: string, version: string) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ version }));
}

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-patched-deps-'));
    roots.push(root);
    const pi = path.join(root, 'node_modules/@earendil-works/pi-coding-agent');
    writePackage(pi, '0.85.1');
    const packages: Record<string, Record<string, unknown>> = {};
    for (const [name, [oldVersion, patchedVersion]] of Object.entries(versions)) {
        const direct = `node_modules/${name}`;
        const nested = `node_modules/@earendil-works/pi-coding-agent/node_modules/${name}`;
        writePackage(path.join(root, direct), patchedVersion);
        writePackage(path.join(root, nested), oldVersion);
        packages[direct] = {
            version: patchedVersion,
            resolved: `https://registry.npmjs.org/${name}/-/${name}-${patchedVersion}.tgz`,
            integrity: `sha512-fixture-${name}`
        };
        packages[nested] = { version: oldVersion };
    }
    fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ packages }));
    return { root, pi };
}

function run(root: string, repairLockfile = false) {
    return execFileSync(
        process.execPath,
        [
            '--input-type=module',
            '--eval',
            `const { enforcePatchedTransitives } = await import(${JSON.stringify(script)}); enforcePatchedTransitives(${JSON.stringify(root)}, { repairLockfile: ${repairLockfile} });`
        ],
        { encoding: 'utf8', stdio: 'pipe' }
    );
}

function version(directory: string) {
    return JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')).version;
}

afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('pinned Pi transitive dependency repairs', () => {
    it('repairs installed dependencies and copies real lock metadata without upgrading Pi', () => {
        const { root, pi } = fixture();
        run(root, true);
        const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
        for (const [name, [, patched]] of Object.entries(versions)) {
            expect(version(path.join(pi, 'node_modules', name))).toBe(patched);
            expect(version(path.join(root, 'node_modules', name))).toBe(patched);
            expect(
                lock.packages[`node_modules/@earendil-works/pi-coding-agent/node_modules/${name}`]
            ).toEqual(lock.packages[`node_modules/${name}`]);
        }
        expect(version(pi)).toBe('0.85.1');
        const before = fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8');
        expect(run(root, true)).toBe('');
        expect(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).toBe(before);
    });

    it('normal postinstall fixes actual packages without rewriting the committed lockfile', () => {
        const { root, pi } = fixture();
        const before = fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8');
        run(root);
        expect(version(path.join(pi, 'node_modules/undici'))).toBe('8.12.4');
        expect(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).toBe(before);
    });

    it('validates all replacement versions before changing any nested package', () => {
        const { root, pi } = fixture();
        writePackage(path.join(root, 'node_modules/undici'), '8.9.0');
        expect(() => run(root)).toThrow('below the required patched version');
        expect(version(path.join(pi, 'node_modules/brace-expansion'))).toBe('5.0.9');
    });

    it('rejects lockfile repair without matching integrity metadata before changing packages', () => {
        const { root, pi } = fixture();
        const lockPath = path.join(root, 'package-lock.json');
        const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        delete lock.packages['node_modules/undici'].integrity;
        fs.writeFileSync(lockPath, JSON.stringify(lock));
        expect(() => run(root, true)).toThrow('Missing matching registry lock metadata');
        expect(version(path.join(pi, 'node_modules/brace-expansion'))).toBe('5.0.9');
    });

    it('replaces a vulnerable symlink without traversing or deleting its target', () => {
        const { root, pi } = fixture();
        const oldTarget = path.join(root, 'old-undici');
        writePackage(oldTarget, '8.9.0');
        const nested = path.join(pi, 'node_modules/undici');
        fs.rmSync(nested, { recursive: true });
        fs.symlinkSync(oldTarget, nested, process.platform === 'win32' ? 'junction' : 'dir');
        run(root);
        expect(version(nested)).toBe('8.12.4');
        expect(version(oldTarget)).toBe('8.9.0');
    });

    it('renames a vulnerable copy aside so a nested install script keeps its directory', () => {
        // npm can start a nested package's own postinstall while this script runs; deleting
        // that directory failed `npm install --global` with ENOENT uv_cwd.
        const { root, pi } = fixture();
        const nested = path.join(pi, 'node_modules/protobufjs');
        const inode = fs.statSync(nested).ino;
        run(root);
        expect(version(nested)).toBe('7.6.6');
        const retired = fs
            .readdirSync(path.join(pi, 'node_modules'))
            .filter((entry) => entry.startsWith('.tars-retired-protobufjs-'));
        expect(retired).toHaveLength(1);
        expect(fs.statSync(path.join(pi, 'node_modules', retired[0])).ino).toBe(inode);
    });

    it('keeps a running nested install script working (no ENOENT uv_cwd)', async () => {
        const { root, pi } = fixture();
        const nested = path.join(pi, 'node_modules/protobufjs');
        // Stands in for protobufjs' own postinstall, started by npm in that directory.
        const { spawn } = await import('node:child_process');
        // npm runs `sh -c node scripts/postinstall`; node starts after the shell, so it reads
        // the cwd only once the repair may already have run.
        const child = spawn(
            'sh',
            ['-c', `read go; "${process.execPath}" -e "process.cwd(); console.log('ok')" 2>&1`],
            { cwd: nested, stdio: ['pipe', 'pipe', 'inherit'] }
        );
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
        const exited = new Promise((resolve) => child.once('exit', resolve));
        run(root);
        child.stdin.end('go\n');
        await exited;
        expect(out).toContain('ok');
        expect(out).not.toContain('uv_cwd');
    });

    it('removes copies retired by an earlier run without touching symlink targets', () => {
        const { root, pi } = fixture();
        const oldTarget = path.join(root, 'old-undici');
        writePackage(oldTarget, '8.9.0');
        const nested = path.join(pi, 'node_modules/undici');
        fs.rmSync(nested, { recursive: true });
        fs.symlinkSync(oldTarget, nested, process.platform === 'win32' ? 'junction' : 'dir');
        run(root);
        expect(run(root)).toBe('');
        const left = fs
            .readdirSync(path.join(pi, 'node_modules'))
            .filter((entry) => entry.startsWith('.tars-retired-'));
        expect(left).toEqual([]);
        expect(version(oldTarget)).toBe('8.9.0');
    });
});

import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    describeTool,
    isReviewedTool,
    toolPreview,
    verdictFor,
    type Authority
} from '../../harness/policy.js';

const routed = (name: string, args: unknown = {}) =>
    ['invoke_extension_tool', { name, arguments: args }] as const;

describe('permission policy', () => {
    const calls = [
        ['read', { path: 'notes.md' }],
        ['web_fetch', { url: 'https://example.org' }],
        ['upcoming_calendar', { days: 1 }],
        ['manage_tasks', { action: 'list' }],
        ['manage_tasks', { action: 'create' }],
        ['manage_workers', { action: 'launch' }],
        ['write', { path: 'report.md' }],
        ['memory', {}],
        ['manage_facts', { action: 'list' }],
        ['manage_facts', { action: 'store' }],
        ['bash', { command: 'date' }],
        ['send_notification', {}],
        ['unknown_tool', {}],
        routed('qt_get_positions'),
        routed('shopify_partner_push_app_event'),
        routed('unknown_tool')
    ] as const;
    const table = (authority: Authority) =>
        calls.map(([name, args]) => verdictFor(authority, name, args));

    it('lets the owner do everything', () => {
        expect(new Set(table('owner'))).toEqual(new Set(['run']));
    });
    it('gives a guest nothing', () => {
        expect(new Set(table('guest'))).toEqual(new Set(['deny']));
    });
    it('lets speech read, and holds every change for a tap', () => {
        expect(table('spoken')).toEqual([
            'run',
            'run',
            'run',
            'run',
            'confirm',
            'confirm',
            'confirm',
            'run', // Memory tools only suggest on a spoken turn.
            'run',
            'run',
            'deny',
            'deny',
            'confirm',
            'run',
            'confirm',
            'confirm'
        ]);
    });
    it('lets scheduled work do all but message the owner and change memory', () => {
        expect(table('automation')).toEqual([
            'run',
            'run',
            'run',
            'run',
            'run',
            'run',
            'run',
            'deny',
            'run',
            'deny',
            'run',
            'deny',
            'run',
            'run',
            'run',
            'run'
        ]);
    });

    it.each([
        '/home/me/.tars/.env',
        '.env.production',
        '/home/me/.ssh/config',
        '/home/me/.ssh/../.ssh/id_ed25519',
        '/srv/app/credentials.json',
        '/srv/app/oauth-token.txt',
        'certs/server.pem'
    ])('never opens a login file from speech: %s', (path) => {
        expect(verdictFor('spoken', 'read', { path })).toBe('deny');
        expect(verdictFor('owner', 'read', { path })).toBe('run');
    });

    it('keeps sign-ins, keys and hidden files away from speech, however the path is written', () => {
        const home = '/home/owner/.tars';
        for (const path of [
            'auth.json',
            '@auth.json',
            './skills/../auth.json',
            `${home}/auth.json`,
            '~/.tars/auth.json',
            `file://${home}/auth%2Ejson`,
            'file://%',
            `${home}/models.json`,
            `${home}/.env`,
            '~/.config/gws/credentials.json',
            '~/.docker/config.json',
            '~/.git-credentials',
            '~/.ssh/config',
            '/proc/self/environ',
            'keys/server.pem',
            `${home}/secrets/provider.json`,
            `${home}/gateway-creds.json`,
            `${home}/connectors-v2/google.json`,
            `${home}/supervisor-environ.bak-1`,
            `${home}/models-store.json`
        ]) {
            expect(verdictFor('spoken', 'read', { path }), path).toBe('deny');
            expect(verdictFor('owner', 'read', { path }), path).toBe('run');
        }
        for (const path of [
            'notes.md',
            './notes.md',
            '../notes.md',
            `${home}/skills/health/SKILL.md`,
            '~/.tars/workspace/MEMORY.md',
            `${home}/workspace/environment.md`,
            `${home}/data/credit-cards-compared.md`,
            '/home/owner/reports/authors.json'
        ])
            expect(verdictFor('spoken', 'read', { path }), path).toBe('run');
    });
    it('checks the file the reader opens, not only the words in the path', () => {
        const up = '../'.repeat(40);
        const dir = mkdtempSync(join(tmpdir(), 'policy-'));
        try {
            writeFileSync(join(dir, 'auth.json'), '{}');
            writeFileSync(join(dir, 'plain.md'), 'x');
            symlinkSync(join(dir, 'auth.json'), join(dir, 'notes.md'));
            symlinkSync('/dev/zero', join(dir, 'numbers.md'));
            symlinkSync(join(dir, 'plain.md'), join(dir, 'link.md'));
            for (const path of [
                `${up}dev/zero`,
                `~/${up}dev/zero`,
                `@${up}proc/self/environ`,
                '/dev',
                join(dir, 'notes.md'),
                join(dir, 'numbers.md'),
                'data/gateway/gateway.sqlite',
                'data/gateway/gateway.sqlite-wal',
                'data/memory-ledger.db'
            ])
                expect(verdictFor('spoken', 'read', { path }), path).toBe('deny');
            for (const path of [join(dir, 'link.md'), join(dir, 'missing.md'), '~/notes.md'])
                expect(verdictFor('spoken', 'read', { path }), path).toBe('run');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
    it('judges a routed call by the tool it names, however it is written', () => {
        expect(verdictFor('spoken', 'invoke_extension_tool', undefined)).toBe('confirm');
        expect(verdictFor('spoken', 'invoke_extension_tool', { name: 7 })).toBe('confirm');
        expect(verdictFor('spoken', ...routed('bash'))).toBe('deny');
        for (const name of ['constructor', '__proto__', 'toString'])
            expect(verdictFor('spoken', name, {})).toBe('confirm');
    });

    it('knows which tools were reviewed', () => {
        for (const name of ['bash', 'web_fetch', 'qt_get_quotes', 'invoke_extension_tool'])
            expect(isReviewedTool(name)).toBe(true);
        for (const name of ['new_tool', 'shopify_partner_execute_custom_query', 'constructor'])
            expect(isReviewedTool(name)).toBe(false);
    });
});

describe('what the owner sees for a call', () => {
    it('names skills, files, searches and extensions without exposing results', () => {
        expect(describeTool('read', { path: '/home/me/skills/health/SKILL.md' })).toMatchObject({
            label: 'Skill',
            detail: 'health',
            quiet: true
        });
        expect(describeTool('web_search', { query: 'weather\nin  Toronto' })).toMatchObject({
            label: 'Web search',
            detail: 'weather in Toronto',
            quiet: false
        });
        expect(describeTool(...routed('qt_get_positions'))).toMatchObject({
            name: 'qt_get_positions',
            label: 'Questrade',
            detail: 'positions',
            quiet: true
        });
        expect(describeTool(...routed('get_sleep_details'))).toMatchObject({
            label: 'Ultrahuman',
            detail: 'sleep details'
        });
        expect(describeTool('new_tool', { path: 'secret place' })).toEqual({
            name: 'new_tool',
            label: 'New tool',
            quiet: true
        });
    });
    it('redacts short credentials in a command by where they stand', () => {
        for (const command of [
            'curl -H "Authorization: Bearer Hunter2x" https://example.org',
            "curl -H 'X-Api-Key: Hunter2x' https://example.org",
            'curl -u admin:Hunter2x https://example.org',
            'curl "https://example.org/?q=1&api_key=Hunter2x"',
            'tool --api-key Hunter2x --verbose',
            'tool --password="Hunter2x y" run',
            'DB_PASSWORD=Hunter2x ./run.sh',
            'psql postgres://owner:Hunter2x@db/app',
            'mysql -u root -pHunter2x app',
            'sshpass -p Hunter2x ssh host',
            `curl -d '{"user":"a","password":"Hunter2x"}' https://example.org`,
            'curl -b "Cookie: session=Hunter2x" https://example.org',
            'curl -s -b session=Hunter2x https://example.org',
            "curl -b 'a=1; session=Hunter2x' https://example.org"
        ]) {
            const { detail } = describeTool('bash', { command });
            expect(detail, command).toContain('[REDACTED');
            expect(detail, command).not.toContain('Hunter2x');
        }
        for (const command of [
            'mkdir -p reports && ls -la',
            'ssh -p 2222 host uptime',
            'git log --author=owner -5',
            'cat tokens.md | wc -l',
            'curl -b cookies.txt https://example.org',
            'git checkout -b fix/a=b',
            'serve --max-tokens 512 --token-count=9',
            `curl -d '{"max_tokens":512}' localhost`
        ])
            expect(describeTool('bash', { command }).detail).toBe(command);
        for (const query of [
            'basic income canada',
            'best cookie: chewy or crisp',
            'bearer shares meaning',
            'password manager reviews'
        ])
            expect(describeTool('web_search', { query }).detail).toBe(query);
    });
    it('stays fast on a very long command or result, and leaves results readable', () => {
        const started = performance.now();
        for (const unit of ['-', 'a-', '--token', 'x-', 'curl -b ', "'", '"token', 'eyJ-'])
            for (const text of [unit.repeat(200_000 / unit.length), `${unit.repeat(30_000)}=x`]) {
                describeTool('bash', { command: text });
                toolPreview(false, text);
            }
        expect(performance.now() - started).toBeLessThan(3_000);
        expect(toolPreview(false, '{"max_tokens":512,"cookie":"chewy"}')).toBe(
            '{"max_tokens":512,"cookie":"chewy"}'
        );
    });
    it('never shows a memory value, a credential or a personal result', () => {
        const fact = describeTool('manage_facts', { action: 'store', value: 'private value' });
        expect(JSON.stringify(fact)).not.toContain('private');
        const key = `sk-proj-${'a'.repeat(36)}`;
        expect(JSON.stringify(describeTool('bash', { command: `curl -H ${key}` }))).not.toContain(
            key
        );
        expect(toolPreview(true, 'private result')).toBeUndefined();
        expect(toolPreview(false, `ok ${key}`)).not.toContain(key);
        expect(toolPreview(false, 'word '.repeat(100))).toHaveLength(160);
        expect(toolPreview(false, ' \n ')).toBeUndefined();
    });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { describeCapabilities } from '../../cli/commands/doctor.js';
import { type Config } from '../../config/config.js';
import { TarsEngine } from '../../harness/tars-engine.js';
import { inspectCapabilities } from '../../maintenance/capabilities.js';
import { closeMemoryLedgers } from '../../memory/ledger.js';

const directories: string[] = [];
afterEach(() => {
    closeMemoryLedgers();
    for (const directory of directories.splice(0))
        fs.rmSync(directory, { force: true, recursive: true });
});

/** A complete MCP server, so the check runs through the real bridge and a real process. */
const server = (tools: string[]) => `
const tools = ${JSON.stringify(tools)}.map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } }
        : { tools };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});`;

function createHome(extensions: Record<string, string[] | 'broken'>) {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-capabilities-'));
    directories.push(homeDir);
    fs.mkdirSync(path.join(homeDir, 'data'));
    for (const [name, tools] of Object.entries(extensions)) {
        const directory = path.join(homeDir, 'extensions', name);
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(
            path.join(directory, 'server.cjs'),
            tools === 'broken' ? 'process.exit(1);' : server(tools)
        );
        fs.writeFileSync(
            path.join(directory, 'tars-extension.json'),
            JSON.stringify({
                name,
                version: '1.0.0',
                envAllowlist: [],
                mcpServers: {
                    main: { command: process.execPath, args: ['${extensionPath}/server.cjs'] }
                }
            })
        );
    }
    fs.writeFileSync(
        path.join(homeDir, 'extensions', 'extension-enablement.json'),
        JSON.stringify(Object.fromEntries(Object.keys(extensions).map((name) => [name, true])))
    );
    const skill = path.join(homeDir, 'skills', 'health-check');
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
        path.join(skill, 'SKILL.md'),
        '---\nname: health-check\ndescription: Reads the health data.\n---\nRead it.\n'
    );
    return homeDir;
}

const config = (homeDir: string) =>
    ({
        homeDir,
        taskFilePath: path.join(homeDir, 'data', 'tasks.json'),
        systemPromptPath: path.join(homeDir, 'system.md'),
        contextWindowTokens: 200_000,
        piProvider: 'local',
        piModel: 'test'
    }) as Config;

const bundled = {
    'tars-memory': ['manage_facts', 'manage_notes'],
    'tars-search': ['web_search', 'web_fetch'],
    'tars-tasks': ['manage_tasks']
};
const inspect = (homeDir: string) =>
    inspectCapabilities(config(homeDir), new TarsEngine(config(homeDir), undefined, {} as never));

describe('inspectCapabilities', () => {
    it('lists every tool and skill once for all surfaces, with what each may do', async () => {
        const home = createHome({
            ...bundled,
            'questrade-mcp': ['qt_get_positions', 'qt_place_order']
        });
        const report = await inspect(home);
        expect(report.problems).toEqual([]);
        expect(report.tools).toEqual(
            expect.arrayContaining(['bash', 'upcoming_calendar', 'qt_get_positions'])
        );
        expect(report.skills).toContain('health-check');
        expect(report.extensions).toContainEqual({
            extension: 'questrade-mcp',
            tools: ['qt_get_positions', 'qt_place_order']
        });
        // A tool nobody reviewed is never mistaken for a read.
        expect(report.unreviewed).toEqual(['qt_place_order']);
        const text = describeCapabilities(report);
        expect(text).toMatch(/Discord, app Chat, terminal, relay( +yes){6}/);
        expect(text).toMatch(/Voice +yes +asks +yes +asks +no +no/);
        expect(text).toMatch(/Scheduled tasks, Pulse +yes +yes +no +yes +yes +no/);
        expect(text).toMatch(/Private chat, Discord servers( +no){6}/);
        expect(text).toContain('No problems.');
    });

    it('reports a bundled extension copy that is older than the release', async () => {
        const home = createHome(bundled);
        const bundledSource = path.resolve('extensions', 'tasks');
        const copy = path.join(home, 'extensions', 'tars-tasks');
        fs.cpSync(path.join(bundledSource, 'src'), path.join(copy, 'src'), { recursive: true });
        fs.copyFileSync(
            path.join(bundledSource, 'package-lock.json'),
            path.join(copy, 'package-lock.json')
        );
        fs.writeFileSync(
            path.join(copy, '.tars-managed-extension.json'),
            JSON.stringify({ schemaVersion: 1, name: 'tars-tasks' })
        );
        const manifest = path.join(copy, 'tars-extension.json');
        const test = fs.readFileSync(manifest, 'utf8');
        const outdated = expect.stringContaining('tars-tasks is older than this release');
        // The test server has its own manifest, so the copy differs.
        expect((await inspect(home)).problems).toEqual([outdated]);
        fs.copyFileSync(path.join(bundledSource, 'tars-extension.json'), manifest);
        expect((await inspect(home)).problems).not.toContainEqual(outdated);
        fs.writeFileSync(manifest, test);
        fs.appendFileSync(path.join(copy, 'src', 'server.ts'), '// changed');
        expect((await inspect(home)).problems).toEqual([outdated]);
    });

    it('reports an extension that gives nothing, a lost tool, a broken skill and a failing task', async () => {
        const home = createHome({ ...bundled, 'tars-search': 'broken', ultrahuman: 'broken' });
        const skill = path.join(home, 'skills', 'no-header');
        fs.mkdirSync(skill);
        fs.writeFileSync(path.join(skill, 'SKILL.md'), 'No header here.');
        const now = new Date().toISOString();
        fs.writeFileSync(
            path.join(home, 'data', 'tasks.json'),
            JSON.stringify([
                {
                    id: 'health',
                    title: 'Health',
                    prompt: 'Check it.',
                    source: 'user',
                    schedule: '0 9 * * *',
                    nextRun: now,
                    enabled: true,
                    mode: 'notify',
                    failedCount: 4,
                    createdAt: now,
                    updatedAt: now
                }
            ])
        );
        const report = await inspect(home);
        expect(report.tasks).toEqual({ enabled: 1, failing: 1 });
        expect(report.problems).toEqual([
            'Missing tool: web_search.',
            'Missing tool: web_fetch.',
            expect.stringContaining('Extension tars-search is on but gave no tools.'),
            expect.stringContaining('Extension ultrahuman is on but gave no tools.'),
            expect.stringContaining('1 skill folder(s) did not load.'),
            '1 enabled task(s) failed on their last run.'
        ]);
    });
});

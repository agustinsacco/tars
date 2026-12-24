import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { TaskStore } from './store.js';

test('manage_tasks creates, edits and removes a check script', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tars-task-server-'));
    const client = new Client({ name: 'test', version: '1.0.0' });
    try {
        await client.connect(
            new StdioClientTransport({
                command: process.execPath,
                args: [fileURLToPath(new URL('./server.js', import.meta.url))],
                env: { TARS_HOME: home, HOME: home, PATH: process.env.PATH ?? '' },
                stderr: 'ignore'
            })
        );
        const call = async (args: Record<string, unknown>): Promise<string> => {
            const result = await client.callTool({ name: 'manage_tasks', arguments: args });
            const text = JSON.stringify(result.content);
            assert.notEqual(result.isError, true, text);
            return text;
        };
        const store = new TaskStore(path.join(home, 'data', 'tasks.json'));
        const { tools } = await client.listTools();
        assert.ok('monitorScript' in (tools[0].inputSchema.properties ?? {}));

        await call({
            action: 'create',
            title: 'Watch the page',
            prompt: 'Summarize what changed.',
            schedule: '0 9 * * *',
            mode: 'on-change',
            monitorScript: 'echo one'
        });
        const [created] = await store.loadTasks();
        assert.equal(created.monitorScript, 'echo one');
        assert.match(await call({ action: 'list' }), /echo one/);

        const { id } = created;
        await store.updateTask(id, { lastMonitorHash: 'a'.repeat(64) });
        await call({ action: 'modify', id, title: 'Watch the status page' });
        assert.ok((await store.loadTasks())[0].lastMonitorHash);

        await call({ action: 'modify', id, monitorScript: 'echo two' });
        const [edited] = await store.loadTasks();
        assert.equal(edited.monitorScript, 'echo two');
        assert.equal(edited.lastMonitorHash, undefined);

        await call({ action: 'modify', id, monitorScript: '' });
        assert.equal((await store.loadTasks())[0].monitorScript, undefined);
    } finally {
        await client.close();
        await fs.rm(home, { recursive: true, force: true });
    }
});

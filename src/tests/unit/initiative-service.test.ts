import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { withAttentionStore } from '../../attention/attention-store.js';
import { type Config } from '../../config/config.js';
import { InitiativeService } from '../../initiative/initiative-service.js';
import { ObjectiveStore } from '../../initiative/objective-store.js';

const temporaryDirectories: string[] = [];
const previousPm2Home = process.env.PM2_HOME;

afterEach(() => {
    if (previousPm2Home === undefined) delete process.env.PM2_HOME;
    else process.env.PM2_HOME = previousPm2Home;
    for (const directory of temporaryDirectories.splice(0)) {
        fs.rmSync(directory, { force: true, recursive: true });
    }
});

function createConfig(homeDir: string): Config {
    return {
        configFilePath: path.join(homeDir, 'config.json'),
        homeDir,
        primaryChannel: 'discord',
        channels: { discord: { enabled: true } },
        initiative: {
            intervalSec: 60,
            maxNotificationsPerDay: 3,
            mode: 'propose',
            quietHoursEnd: 0,
            quietHoursStart: 0,
            repeatAfterHours: 24
        },
        sessionFilePath: path.join(homeDir, 'data', 'session.json'),
        taskFilePath: path.join(homeDir, 'data', 'tasks.json')
    } as unknown as Config;
}

const waiting = (homeDir: string, at: Date) =>
    withAttentionStore(homeDir, (store) => store.dueDeliveries(at));

describe('InitiativeService', () => {
    it('proposes a due objective once and deduplicates later checks', async () => {
        // ARRANGE
        const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-initiative-'));
        temporaryDirectories.push(homeDir);
        process.env.PM2_HOME = path.join(homeDir, 'pm2');
        const config = createConfig(homeDir);
        const store = new ObjectiveStore(path.join(homeDir, 'data', 'objectives.json'));
        await store.create({
            desiredOutcome: 'Prepare a useful next step.',
            reviewAt: '2026-07-19T12:00:00.000Z',
            successCriteria: ['A next step is ready'],
            title: 'Advance personal project'
        });
        const service = new InitiativeService(config);
        const firstTick = new Date('2026-07-20T12:00:00.000Z');

        // ACT
        await service.tick(firstTick);
        await service.tick(new Date(firstTick.getTime() + 61_000));

        // ASSERT
        expect(waiting(homeDir, firstTick)).toMatchObject([
            {
                destination: 'discord',
                title: expect.stringContaining('on this host need'),
                detail: expect.stringContaining('Advance personal project')
            }
        ]);
    });

    it('retries an alert after quiet hours instead of consuming it', async () => {
        // ARRANGE
        const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-initiative-quiet-'));
        temporaryDirectories.push(homeDir);
        process.env.PM2_HOME = path.join(homeDir, 'pm2');
        const config = createConfig(homeDir);
        config.initiative.quietHoursStart = 22;
        config.initiative.quietHoursEnd = 8;
        const store = new ObjectiveStore(path.join(homeDir, 'data', 'objectives.json'));
        await store.create({
            desiredOutcome: 'Review the waiting item.',
            reviewAt: '2026-07-19T12:00:00.000Z',
            successCriteria: ['The item was reviewed'],
            title: 'Waiting item'
        });
        const service = new InitiativeService(config);

        // ACT
        const night = new Date(2026, 6, 20, 23, 0, 0);
        const morning = new Date(2026, 6, 21, 9, 0, 0);
        await service.tick(night);
        expect(waiting(homeDir, night)).toEqual([]);
        await service.tick(morning);

        // ASSERT
        expect(waiting(homeDir, morning)).toMatchObject([
            { detail: expect.stringContaining('Waiting item') }
        ]);
    });
});

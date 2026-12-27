import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import inquirer from 'inquirer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { secret } from '../../cli/commands/secret.js';
import { Config } from '../../config/config.js';

vi.mock('inquirer', () => ({ default: { prompt: vi.fn() } }));

const terminal = process.stdin.isTTY;
let home: string;

beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-secret-'));
    vi.spyOn(Config, 'getInstance').mockReturnValue({ homeDir: home } as Config);
    process.stdin.isTTY = true;
});

afterEach(() => {
    process.stdin.isTTY = terminal;
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
});

it('asks for the value in a terminal, stores it and never prints it', async () => {
    const printed = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(inquirer.prompt).mockResolvedValue({ value: ' lab-value-1 ' });

    await secret('set', 'EXAMPLE_API_KEY');

    expect(fs.readFileSync(path.join(home, '.env'), 'utf8')).toContain('lab-value-1');
    expect(fs.statSync(path.join(home, '.env')).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(vi.mocked(inquirer.prompt).mock.calls)).toContain('"password"');
    expect(JSON.stringify(printed.mock.calls)).not.toContain('lab-value-1');
});

it('stores nothing for an empty answer', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(inquirer.prompt).mockResolvedValue({ value: '' });

    await secret('set', 'EXAMPLE_API_KEY');

    expect(fs.existsSync(path.join(home, '.env'))).toBe(false);
});

import { exec } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const run = promisify(exec);
const TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 1_024 * 1_024;
const MAX_PROMPT_CHARS = 8_000;

export type MonitorProbe =
    | { readonly status: 'unchanged' }
    | { readonly status: 'changed'; readonly hash: string; readonly output: string }
    | { readonly status: 'failed'; readonly error: string };

/**
 * Runs the owner's check script for a task and compares its output with the last successful run.
 * No change means no model run. A failed script is never a change and never moves the baseline.
 */
export async function probeMonitorScript(
    script: string,
    previousHash: string | undefined
): Promise<MonitorProbe> {
    try {
        const { stdout } = await run(script, { timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES });
        const hash = createHash('sha256').update(stdout).digest('hex');
        return hash === previousHash
            ? { status: 'unchanged' }
            : { status: 'changed', hash, output: stdout.slice(0, MAX_PROMPT_CHARS) };
    } catch (error) {
        return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
}

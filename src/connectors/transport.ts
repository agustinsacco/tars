import { execFile } from 'node:child_process';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { ConnectorError } from './types.js';

const MAX_RESPONSE_BYTES = 512 * 1024;
const REQUEST_MS = 8_000;

export type GwsRunner = (args: readonly string[], signal?: AbortSignal) => Promise<unknown>;
export interface ConnectorRuntimeOptions {
    fetch?: typeof fetch;
    runGws?: GwsRunner;
    now?: () => number;
    wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

export function throwIfCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) throw new DOMException('Connector request cancelled.', 'AbortError');
}

function classifyGwsFailure(output: string): ConnectorError {
    if (/rateLimitExceeded|userRateLimitExceeded|RESOURCE_EXHAUSTED|\b429\b/i.test(output)) {
        return new ConnectorError('rate-limited');
    }
    if (/invalid_grant|UNAUTHENTICATED|no credentials found|\b401\b/i.test(output)) {
        return new ConnectorError('expired');
    }
    if (/insufficientPermissions|PERMISSION_DENIED|\b403\b/i.test(output)) {
        return new ConnectorError('limited');
    }
    return new ConnectorError('unavailable');
}

export function gwsConfigDir(home: string): string {
    return path.resolve(home, '.config', 'gws');
}

function localGws(home: string): GwsRunner {
    const profile = gwsConfigDir(home);
    const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: home,
        LANG: 'C.UTF-8',
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        GOOGLE_WORKSPACE_CLI_CONFIG_DIR: profile
    };
    return (args, signal) =>
        new Promise((resolve, reject) => {
            execFile(
                'gws',
                [...args],
                {
                    cwd: profile,
                    env,
                    shell: false,
                    signal,
                    maxBuffer: MAX_RESPONSE_BYTES,
                    timeout: REQUEST_MS,
                    killSignal: 'SIGKILL'
                },
                (error, stdout, stderr) => {
                    if (signal?.aborted)
                        reject(new DOMException('Connector request cancelled.', 'AbortError'));
                    else if (error) reject(classifyGwsFailure(`${stderr}\n${stdout}`));
                    else {
                        try {
                            resolve(JSON.parse(stdout) as unknown);
                        } catch {
                            reject(new ConnectorError('unavailable'));
                        }
                    }
                }
            );
        });
}

export interface ConnectorRuntime {
    now: () => number;
    wait: NonNullable<ConnectorRuntimeOptions['wait']>;
    runGws: GwsRunner;
    request: (
        url: URL,
        init: RequestInit,
        signal?: AbortSignal
    ) => Promise<{ status: number; body: unknown }>;
}

export function createRuntime(home: string, options: ConnectorRuntimeOptions): ConnectorRuntime {
    const fetcher = options.fetch ?? globalThis.fetch;
    return {
        now: options.now ?? Date.now,
        wait:
            options.wait ??
            ((milliseconds, signal) => setTimeout(milliseconds, undefined, { signal })),
        runGws: options.runGws ?? localGws(home),
        async request(url, init, signal) {
            throwIfCancelled(signal);
            const timeout = AbortSignal.timeout(REQUEST_MS);
            try {
                const response = await fetcher(url, {
                    ...init,
                    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                    redirect: 'error',
                    cache: 'no-store'
                });
                const reader = response.body?.getReader();
                if (!reader) return { status: response.status, body: undefined };
                const chunks: Uint8Array[] = [];
                let bytes = 0;
                try {
                    while (true) {
                        const { value, done } = await reader.read();
                        if (done) break;
                        bytes += value.byteLength;
                        if (bytes > MAX_RESPONSE_BYTES) {
                            await reader.cancel();
                            throw new ConnectorError('unavailable');
                        }
                        chunks.push(value);
                    }
                } finally {
                    reader.releaseLock();
                }
                try {
                    return {
                        status: response.status,
                        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
                    };
                } catch {
                    return { status: response.status, body: undefined };
                }
            } catch {
                throwIfCancelled(signal);
                throw new ConnectorError('unavailable');
            }
        }
    };
}

export function httpFailure(status: number): ConnectorError {
    if (status === 401) return new ConnectorError('expired');
    if (status === 403) return new ConnectorError('limited');
    if (status === 429) return new ConnectorError('rate-limited');
    return new ConnectorError('unavailable');
}

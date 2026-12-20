import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { writePrivateJson } from '../cli/config-file.js';
import { withTarsStartupLock } from '../utils/startup-lock.js';
import {
    accountIdSchema,
    address,
    ConnectorError,
    connectorOperations,
    failure,
    instant,
    providerData,
    type ConnectorProvider
} from './types.js';

export const microsoftClientId = z.uuid();
const secret = z.string().min(1).max(32_768);
const common = {
    version: z.literal(1),
    id: accountIdSchema,
    accountLabel: z.string().min(1).max(256),
    operations: connectorOperations,
    checkedAt: instant,
    lastReadAt: instant.optional(),
    status: z.union([z.literal('ready'), failure])
};

const googleAccount = z
    .object({
        ...common,
        provider: z.literal('google'),
        calendarId: z.string().min(1).max(512).optional(),
        mailAddress: address.optional()
    })
    .refine((account) =>
        account.operations.every((operation) =>
            operation === 'calendar' ? account.calendarId : account.mailAddress
        )
    );

const microsoftAccount = z.object({
    ...common,
    provider: z.literal('microsoft'),
    clientId: microsoftClientId,
    profileId: z.string().min(1).max(512),
    tokens: z.object({
        accessToken: secret,
        refreshToken: secret,
        expiresAt: z.number().int().positive()
    })
});

export type GoogleAccount = z.infer<typeof googleAccount>;
export type MicrosoftAccount = z.infer<typeof microsoftAccount>;
export type Account = GoogleAccount | MicrosoftAccount;
export type MicrosoftTokens = MicrosoftAccount['tokens'];

export function isMissing(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function ownerOnly(stats: { mode: number; uid: number }): boolean {
    return (
        (stats.mode & 0o077) === 0 &&
        (process.getuid === undefined || stats.uid === process.getuid())
    );
}

export class ConnectionStore {
    private readonly directory: string;
    constructor(home: string) {
        this.directory = path.join(home, 'connectors-v2');
    }

    private file(provider: ConnectorProvider): string {
        // The existing brain exporter excludes filenames with a '.secret.' component by default.
        return path.join(
            this.directory,
            provider === 'microsoft' ? 'microsoft.secret.json' : 'google.json'
        );
    }

    private async assertDirectory(): Promise<void> {
        const stats = await fs.lstat(this.directory);
        if (!stats.isDirectory() || !ownerOnly(stats)) throw new ConnectorError('unavailable');
    }

    async read(provider: ConnectorProvider): Promise<Account | undefined> {
        try {
            await this.assertDirectory();
            const file = await fs.open(
                this.file(provider),
                constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
            );
            try {
                const stats = await file.stat();
                if (!stats.isFile() || !ownerOnly(stats) || stats.size > 128 * 1024) {
                    throw new ConnectorError('unavailable');
                }
                const contents: unknown = JSON.parse(await file.readFile('utf8'));
                return provider === 'google'
                    ? providerData(googleAccount, contents)
                    : providerData(microsoftAccount, contents);
            } finally {
                await file.close();
            }
        } catch (error) {
            if (isMissing(error)) return undefined;
            throw new ConnectorError('unavailable');
        }
    }

    async locked<T>(operation: () => Promise<T>): Promise<T> {
        try {
            await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
            await this.assertDirectory();
            return await withTarsStartupLock(this.directory, operation);
        } catch (error) {
            if (
                error instanceof ConnectorError ||
                (error instanceof Error && error.name === 'AbortError')
            )
                throw error;
            throw new ConnectorError('unavailable');
        }
    }

    async write(account: Account): Promise<void> {
        await writePrivateJson(this.file(account.provider), account);
    }

    async remove(provider: ConnectorProvider): Promise<void> {
        await fs.rm(this.file(provider), { force: true });
    }
}

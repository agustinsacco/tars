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
    localOperations,
    providerData,
    type ConnectorProvider
} from './types.js';

export const microsoftClientId = z.uuid();
const secret = z.string().min(1).max(32_768);
const tokens = z.object({
    accessToken: secret,
    refreshToken: secret,
    expiresAt: z.number().int().positive()
});
export type OAuthTokens = z.infer<typeof tokens>;
const oauthClient = z.strictObject({
    clientId: z.string().regex(/^[a-zA-Z0-9._-]{1,256}$/),
    clientSecret: z.string().min(1).max(1024).regex(/^\S+$/),
    redirectUri: z.url({ protocol: /^https$/ }).max(540)
});
export type OAuthClient = z.infer<typeof oauthClient>;
const attempt = z.strictObject({
    id: accountIdSchema,
    previousId: accountIdSchema.optional(),
    state: z.string(),
    verifier: z.string(),
    expiresAt: z.number().int(),
    operations: connectorOperations,
    email: address,
    stage: z.enum(['waiting', 'exchanging', 'failed'])
});
export type OAuthAttempt = z.infer<typeof attempt>;
const common = {
    version: z.literal(1),
    id: accountIdSchema,
    accountLabel: z.string().min(1).max(256),
    operations: localOperations,
    consented: connectorOperations.optional(),
    checkedAt: instant,
    lastReadAt: instant.optional(),
    status: z.union([z.literal('ready'), failure])
};

const googleAccount = z
    .object({
        ...common,
        provider: z.literal('google'),
        oauth: oauthClient.extend({ tokens }).optional(),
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
    clientSecret: secret.optional(),
    tokens
});

export type GoogleAccount = z.infer<typeof googleAccount>;
export type MicrosoftAccount = z.infer<typeof microsoftAccount>;
export type Account = GoogleAccount | MicrosoftAccount;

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

    private file(provider: ConnectorProvider, kind: 'client' | 'attempt' | 'account'): string {
        // Ordinary brain exports exclude files with a '.secret.' component.
        const suffix = kind === 'account' ? '' : `.${kind}`;
        return path.join(this.directory, `${provider}${suffix}.secret.json`);
    }

    private async assertDirectory(): Promise<void> {
        const stats = await fs.lstat(this.directory);
        if (!stats.isDirectory() || !ownerOnly(stats)) throw new ConnectorError('unavailable');
    }

    private async readFile<T>(name: string, schema: z.ZodType<T>): Promise<T | undefined> {
        try {
            await this.assertDirectory();
            const file = await fs.open(
                name,
                constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
            );
            try {
                const stats = await file.stat();
                if (!stats.isFile() || !ownerOnly(stats) || stats.size > 128 * 1024) {
                    throw new ConnectorError('unavailable');
                }
                const contents: unknown = JSON.parse(await file.readFile('utf8'));
                return providerData(schema, contents);
            } finally {
                await file.close();
            }
        } catch (error) {
            if (isMissing(error)) return undefined;
            throw new ConnectorError('unavailable');
        }
    }

    async read(provider: ConnectorProvider): Promise<Account | undefined> {
        if (provider === 'microsoft')
            return this.readFile(this.file(provider, 'account'), microsoftAccount);
        return (
            (await this.readFile(this.file(provider, 'account'), googleAccount)) ??
            this.readFile(path.join(this.directory, 'google.json'), googleAccount)
        );
    }

    client(provider: ConnectorProvider) {
        return this.readFile(this.file(provider, 'client'), oauthClient);
    }

    pending(provider: ConnectorProvider) {
        return this.readFile(this.file(provider, 'attempt'), attempt);
    }

    async register(provider: ConnectorProvider, client: OAuthClient): Promise<void> {
        await this.locked(async () => {
            await this.setPending(provider);
            await writePrivateJson(this.file(provider, 'client'), oauthClient.parse(client));
        });
    }

    async setPending(provider: ConnectorProvider, flow?: OAuthAttempt): Promise<void> {
        const file = this.file(provider, 'attempt');
        if (flow) await writePrivateJson(file, flow);
        else await fs.rm(file, { force: true });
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
        const secretFile = this.file(account.provider, 'account');
        if (account.provider === 'microsoft') return writePrivateJson(secretFile, account);
        // Keep gws metadata at its original path, but never write OAuth credentials there.
        const gwsFile = path.join(this.directory, 'google.json');
        await writePrivateJson(account.oauth ? secretFile : gwsFile, account);
        await fs.rm(account.oauth ? gwsFile : secretFile, { force: true });
    }

    async remove(provider: ConnectorProvider): Promise<void> {
        await this.setPending(provider);
        if (provider === 'google')
            await fs.rm(path.join(this.directory, 'google.json'), { force: true });
        await fs.rm(this.file(provider, 'account'), { force: true });
    }
}

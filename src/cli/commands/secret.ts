import chalk from 'chalk';
import inquirer from 'inquirer';
import { SecretsManager } from '../../utils/secrets-manager.js';
import { Config } from '../../config/config.js';
import { withTarsHomeMutationLease } from '../../utils/tars-home-lease.js';

async function readSecret(key: string): Promise<string | undefined> {
    if (process.stdin.isTTY) {
        const { value } = await inquirer.prompt<{ value: string }>([
            { type: 'password', name: 'value', message: `Value of ${key} (hidden):`, mask: '*' }
        ]);
        return value.trim() || undefined;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += buffer.length;
        if (size > 65_536) throw new Error('Secret value exceeds 65536 bytes.');
        chunks.push(buffer);
    }
    const value = Buffer.concat(chunks)
        .toString('utf8')
        .replace(/[\r\n]+$/, '');
    return value || undefined;
}

/**
 * tars secret set <KEY>, which asks for the value
 * printf '%s' "$VALUE" | tars secret set <KEY>
 * tars secret list
 * tars secret remove <KEY>
 */
export async function secret(action: string, key?: string, value?: string): Promise<void> {
    const config = Config.getInstance();
    // Read it first: the lease must not wait for someone to type.
    if (action === 'set' && key) value ??= await readSecret(key);
    if (action === 'set' || action === 'remove') {
        await withTarsHomeMutationLease(config.homeDir, 'modify Tars secrets', () =>
            runSecretAction(config.homeDir, action, key, value)
        );
        return;
    }
    await runSecretAction(config.homeDir, action, key, value);
}

async function runSecretAction(
    tarsHome: string,
    action: string,
    key?: string,
    value?: string
): Promise<void> {
    const secretsManager = new SecretsManager(tarsHome);

    switch (action) {
        case 'set':
            if (!key || !value) {
                console.log(
                    chalk.red(
                        '❌ Usage: tars secret set <KEY>. It asks for the value, or reads it from standard input.'
                    )
                );
                return;
            }
            secretsManager.set(key, value);
            console.log(chalk.green(`✅ Secret ${chalk.bold(key)} stored securely.`));
            console.log(chalk.dim('Tars supervisor will need to restart to pick up the change.'));
            break;

        case 'list': {
            const keys = secretsManager.list();
            if (keys.length === 0) {
                console.log(chalk.yellow('No secrets stored.'));
                return;
            }
            console.log(chalk.cyan.bold('\n🔒 Stored Secrets (Keys only)'));
            console.log(chalk.cyan('──────────────────────────'));
            keys.forEach((k) => console.log(`- ${k}`));
            console.log('');
            break;
        }

        case 'remove':
            if (!key) {
                console.log(chalk.red('❌ Usage: tars secret remove <KEY>'));
                return;
            }
            secretsManager.remove(key);
            console.log(chalk.green(`✅ Secret ${chalk.bold(key)} removed.`));
            break;

        default:
            console.log(chalk.red(`❌ Unknown action: ${action}`));
            console.log(chalk.dim('Try: set, list, remove'));
    }
}

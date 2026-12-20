import chalk from 'chalk';
import { Config } from '../../config/config.js';
import { MemoryManager } from '../../memory/memory-manager.js';
import { closeMemoryLedgers, openMemoryLedger, previewLegacyImport } from '../../memory/ledger.js';
import {
    legacyMemoryDigests,
    ownerMemoryReader,
    resolveMemoryMode
} from '../../memory/ledger-bridge.js';
import { withTarsHomeMutationLease } from '../../utils/tars-home-lease.js';

export async function memory(action: string, ...args: string[]): Promise<void> {
    const config = Config.getInstance();
    await withTarsHomeMutationLease(config.homeDir, `${action} Tars memory`, async () => {
        try {
            await runMemoryAction(config, action, args);
        } finally {
            closeMemoryLedgers();
        }
    });
}

async function runMemoryAction(config: Config, action: string, args: string[]): Promise<void> {
    switch (action) {
        case 'search': {
            const query = args.join(' ');
            if (!query) {
                console.error(chalk.red('❌ Please provide a search query.'));
                return;
            }
            await search(config, query);
            break;
        }

        case 'sync': {
            const manager = new MemoryManager(config);
            try {
                console.log(chalk.cyan('🔄 Syncing knowledge base...'));
                await manager.fullSync();
                console.log(chalk.green('✅ Sync complete.'));
            } finally {
                manager.close();
            }
            break;
        }

        case 'status':
            status(config.homeDir);
            break;

        default:
            console.error(chalk.red(`❌ Unknown action: ${action}`));
    }
}

async function search(config: Config, query: string): Promise<void> {
    const mode = resolveMemoryMode(config.homeDir);
    if (mode.kind === 'blocked') {
        console.error(chalk.red(`❌ ${mode.reason}`));
        process.exitCode = 1;
        return;
    }
    let found = false;
    if (mode.kind === 'ledger') {
        const packet = openMemoryLedger(config.homeDir).recall(ownerMemoryReader(), query, {
            budget: 'deep'
        });
        if (packet.items.length > 0) {
            found = true;
            console.log(chalk.cyan(`\n📌 Remembered for: "${query}"`));
            packet.items.forEach((item, index) => {
                console.log(
                    chalk.white(
                        `\n[${index + 1}] ${chalk.bold(item.kind)} · ${item.scope} · ${item.source} · r${item.revision}`
                    )
                );
                console.log(chalk.gray(item.value));
            });
        }
    }

    const manager = new MemoryManager(config);
    try {
        const results = await manager.search(query);
        if (results.length > 0) {
            found = true;
            console.log(chalk.cyan(`\n🧠 Search Results for: "${query}"`));
            results.forEach((r, i) => {
                console.log(
                    chalk.white(`\n[${i + 1}] ${chalk.bold(r.path)} (Score: ${r.score.toFixed(2)})`)
                );
                console.log(chalk.gray(r.content));
            });
        }
    } finally {
        manager.close();
    }
    if (!found) console.log(chalk.yellow('No matching memories found.'));
}

/** Aggregate counts only; never prints memory content. Read-only in every mode. */
function status(home: string): void {
    const mode = resolveMemoryMode(home);
    if (mode.kind === 'blocked') {
        console.error(chalk.red(`❌ Memory blocked: ${mode.reason}`));
        process.exitCode = 1;
        return;
    }
    if (mode.kind === 'legacy') {
        const preview = previewLegacyImport(home);
        console.log(
            JSON.stringify(
                {
                    mode: 'legacy',
                    writer: 'workspace MEMORY.md/USER.md and tars-memory facts/notes',
                    importPreview: {
                        counts: preview.totals,
                        balanced: preview.balanced,
                        originalsUnchanged: preview.originalsUnchanged
                    }
                },
                null,
                2
            )
        );
        return;
    }
    const ledger = openMemoryLedger(home);
    const current = legacyMemoryDigests(home);
    const recorded = mode.cutover.legacyDigests;
    const legacyChanged =
        Object.keys(current).length !== Object.keys(recorded).length ||
        Object.entries(current).some(([file, digest]) => recorded[file] !== digest);
    console.log(
        JSON.stringify(
            {
                mode: 'ledger',
                writer: 'memory ledger',
                cutoverAt: mode.cutover.cutoverAt,
                memories: ledger.list().length,
                pendingSuggestions: ledger.listCandidates('pending').length,
                legacyChangedSinceCutover: legacyChanged
            },
            null,
            2
        )
    );
    if (legacyChanged)
        console.error(
            chalk.yellow(
                '⚠️ Legacy memory files changed after cutover. Those edits are not in the ledger; review them before any cleanup.'
            )
        );
}

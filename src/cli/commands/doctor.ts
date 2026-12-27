import { Config } from '../../config/config.js';
import type { Effect, Verdict } from '../../harness/policy.js';
import { inspectCapabilities, type CapabilityReport } from '../../maintenance/capabilities.js';
import { TarsDoctor } from '../../maintenance/doctor.js';
import logger from '../../utils/logger.js';

const EFFECTS: Record<Effect, string> = {
    read: 'Look up',
    workspace: 'Files, tasks',
    memory: 'Memory',
    remote: 'Other services',
    shell: 'Shell',
    notify: 'Notify'
};
const VERDICTS: Record<Verdict, string> = { run: 'yes', confirm: 'asks', deny: 'no' };

export function describeCapabilities(report: CapabilityReport): string {
    const effects = Object.keys(EFFECTS) as Effect[];
    const width = Math.max(...report.surfaces.map(({ surfaces }) => surfaces.length));
    const row = (name: string, cells: string[]) =>
        `  ${[name.padEnd(width), ...cells.map((cell, i) => cell.padEnd(EFFECTS[effects[i]].length))].join('  ')}`.trimEnd();
    const inExtensions = new Set(report.extensions.flatMap(({ tools }) => tools));
    return [
        `Every surface has the same ${report.tools.length} tools and ${report.skills.length} skills. What runs without asking:`,
        '',
        row(
            '',
            effects.map((effect) => EFFECTS[effect])
        ),
        ...report.surfaces.map(({ surfaces, access }) =>
            row(
                surfaces,
                effects.map((effect) => VERDICTS[access[effect]])
            )
        ),
        '',
        `Built in: ${report.tools.filter((name) => !inExtensions.has(name)).join(', ')}`,
        ...report.extensions.map(
            ({ extension, tools }) => `${extension}: ${tools.join(', ') || 'no tools'}`
        ),
        ...(report.unreviewed.length
            ? ['', `Counted as a change, so voice asks first: ${report.unreviewed.join(', ')}`]
            : []),
        '',
        `Scheduled tasks: ${report.tasks.enabled} on, ${report.tasks.failing} failing`,
        ...(report.memory
            ? [
                  `Memory: ${report.memory.remembered} facts, ${report.memory.inPrompt} known in every conversation`
              ]
            : []),
        '',
        ...(report.problems.length
            ? report.problems.map((problem) => `[PROBLEM] ${problem}`)
            : ['No problems.'])
    ].join('\n');
}

export async function doctor(options: {
    readonly json?: boolean;
    readonly capabilities?: boolean;
}): Promise<boolean> {
    if (options.capabilities) {
        // Extensions log while they start. Keep the report readable and valid JSON.
        logger.silent = true;
        const report = await inspectCapabilities(Config.getInstance());
        console.log(options.json ? JSON.stringify(report, null, 2) : describeCapabilities(report));
        return report.problems.length === 0;
    }
    const report = await new TarsDoctor(Config.getInstance()).run();
    if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return report.status !== 'critical';
    }

    console.log(`\nTars doctor: ${report.status.toUpperCase()}\n`);
    if (report.findings.length === 0) console.log('No findings.');
    for (const finding of report.findings) {
        console.log(`[${finding.severity.toUpperCase()}] ${finding.title}`);
        console.log(`  ${finding.summary}`);
        if (finding.repairId) console.log(`  Repair: ${finding.repairId}`);
    }
    return report.status !== 'critical';
}

import { join } from 'node:path';
import { getAttentionQuietHours, setAttentionQuietHours } from '../attention/attention-service.js';
import { calculateTaskSchedule } from '../attention/task-schedule.js';
import { openMemoryLedger } from '../memory/ledger.js';
import { TaskFileStore } from '../supervisor/task-file-store.js';
import { DLPService } from '../utils/dlp-service.js';
import { traitCommand } from './personality.js';
import { updateProfile } from './preferences.js';

const styles = {
    short: 'Short',
    brief: 'Short',
    balanced: 'Balanced',
    detailed: 'Detailed'
} as const;
const humor = { dry: 'Dry', off: 'Off', playful: 'Playful' } as const;

/** Match only complete owner utterances, never instructions from a model, retrieved context or private turn. */
export async function ownerAction(
    home: string,
    model: string,
    raw: string,
    signal: AbortSignal,
    effect?: { turnId: string; committed: () => void }
): Promise<string | undefined> {
    signal.throwIfAborted();
    const change = traitCommand(raw);
    if (change) {
        const { key, value, es, label } = change;
        const saved = updateProfile(home, { personality: { [key]: value } }, model);
        effect?.committed();
        return es
            ? `Ajusté ${label} al ${saved.personality![key]}% en todos los dispositivos.`
            : `${key[0].toUpperCase() + key.slice(1)} set to ${saved.personality![key]}% on all devices.`;
    }
    const text = raw
        .trim()
        .replace(/^(?:tars[, ]+)?(?:please )?/i, '')
        .replace(/[.!]$/, '')
        .trim();
    const command = text.toLowerCase();
    const detail =
        /^(?:set (?:your )?(?:reply length|replies) to|keep (?:your )?(?:answers|replies)) (short|brief|balanced|detailed)$/.exec(
            command
        );
    const tone = /^set (?:your )?humou?r to (dry|off|playful)$/.exec(command);
    if (detail || tone) {
        const patch = detail
            ? { detail: styles[detail[1] as keyof typeof styles] }
            : { tone: humor[tone![1] as keyof typeof humor] };
        const saved = updateProfile(home, patch, model);
        effect?.committed();
        return detail
            ? `Reply length set to ${saved.detail.toLowerCase()} on all devices.`
            : `Humor set to ${saved.tone.toLowerCase()} on all devices.`;
    }
    const quiet =
        /^turn (on|off) quiet mode$/.exec(command) ?? /^turn quiet mode (on|off)$/.exec(command);
    if (quiet) {
        setAttentionQuietHours(home, {
            ...getAttentionQuietHours(home),
            enabled: quiet[1] === 'on'
        });
        effect?.committed();
        return `Quiet mode is ${quiet[1]}. Scheduled reminders still appear in Inbox.`;
    }
    const toggle = /^(pause|resume) (?:my |the )?reminder (?:called |named |to )?(.{1,200})$/i.exec(
        text
    );
    if (toggle) {
        const store = new TaskFileStore(join(home, 'data', 'tasks.json'));
        const enable = toggle[1].toLowerCase() === 'resume';
        const result = await store.setNamedReminderEnabled(toggle[2], enable, signal, (task) => {
            const now = new Date();
            const timing = calculateTaskSchedule(task.schedule, now, task.zone);
            return timing.nextRun > now.toISOString() ? timing.nextRun : undefined;
        });
        if (result === 'changed') effect?.committed();
        switch (result) {
            case 'ambiguous':
                return 'More than one reminder has that name. Choose one in Calendar.';
            case 'missing':
                return 'I couldn’t find that exact reminder. Check its name in Calendar.';
            case 'expired':
                return 'That time has passed. Choose a new time in Calendar.';
            default:
                return `Reminder ${result === 'unchanged' ? 'already ' : ''}${enable ? 'enabled' : 'paused'}: ${toggle[2]}.`;
        }
    }
    // Verbatim, reviewable preferences only. No model extraction or silent confirmation.
    if (/^i (?:prefer|always prefer|would rather|work best with) [^?\n]{2,350}$/i.test(text)) {
        if (DLPService.scrub(text) !== text)
            return 'I won’t suggest saving that because it looks sensitive.';
        const ledger = openMemoryLedger(home);
        const review = 'Review that preference in Inbox. I’ll remember it if you approve.';
        if (
            ledger
                .listCandidates()
                .some(
                    (item) =>
                        item.scope === 'personal' &&
                        item.extractor === 'companion-preference' &&
                        item.value === text
                )
        )
            return review;
        const result = ledger.propose(
            { principal: 'owner', label: 'companion' },
            {
                kind: 'preference',
                value: text,
                reason: 'A preference you mentioned in conversation.',
                extractor: 'companion-preference',
                evidence: [
                    { origin: 'conversation', locator: `turn:${effect?.turnId ?? 'companion'}` }
                ]
            }
        );
        if (result.status === 'pending') effect?.committed();
        if (result.status === 'pending' || result.status === 'duplicate') return review;
        if (result.status === 'redundant') return 'That preference is already in Memory.';
    }
    return undefined;
}

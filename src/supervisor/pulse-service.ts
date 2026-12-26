import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import {
    ALERT_RULES,
    AlertFields,
    alertFromText,
    alertRecord,
    buildAlert,
    type Alert
} from '../attention/alert.js';
import { type AttentionNotice, withAttentionStore } from '../attention/attention-store.js';
import { alertNotice } from '../attention/delivery-outbox.js';
import type { Config } from '../config/config.js';
import { parseHeartbeatDirectives, WorkspaceStore } from '../memory/workspace-store.js';
import { DLPService } from '../utils/dlp-service.js';
import logger from '../utils/logger.js';
import { readModelJson } from '../utils/model-json.js';
import { ExecutionBusyError } from '../harness/execution-busy-error.js';
import type { Supervisor } from '../harness/supervisor.js';

const PulseStateSchema = z.object({
    tickCount: z.number().int().nonnegative().default(0),
    currentDelayMs: z.number().int().positive().optional(),
    lastDigest: z.string().optional(),
    lastNoticeDigest: z.string().optional(),
    lastTickAt: z.string().datetime().optional(),
    /** What earlier wakes found, in the model's own words, oldest first. */
    journal: z.array(z.object({ at: z.string(), note: z.string() })).default([]),
    day: z.string().optional(),
    wakesToday: z.number().int().nonnegative().default(0),
    errorStreak: z.number().int().nonnegative().default(0),
    parkedReason: z.string().max(400).optional()
});
type PulseState = z.infer<typeof PulseStateSchema>;

const Note = z.string().trim().nullish();
const PulseDecisionSchema = z.union([
    z.object({ status: z.literal('silent'), note: Note }),
    AlertFields.extend({ status: z.literal('notify'), note: Note }),
    // The form before alerts had a layout.
    z.object({
        status: z.literal('notify'),
        note: Note,
        message: z.string().trim().min(1).max(2_000)
    })
]);
type PulseDecision = z.infer<typeof PulseDecisionSchema>;

export type PulseTickResult =
    | 'disabled'
    | 'skipped-parked'
    | 'skipped-empty'
    | 'skipped-quiet-hours'
    | 'skipped-busy'
    | 'skipped-budget'
    | 'ran-silent'
    | 'ran-unchanged'
    | 'ran-changed'
    | 'error';

export const PULSE_SILENT_SENTINEL = '[SILENT]';
const ERROR_PARK_THRESHOLD = 5;
const WAKE_TIMEOUT_MS = 15 * 60_000;
const JOURNAL_ENTRIES = 8;
const JOURNAL_CHARS = 240;
/** Finding an extension is not using it. */
const DISCOVERY = 'discover_extension_tools';
const NOTHING_CHECKED =
    'Your last answer to this wake did not use a tool, so nothing was checked. Call the tools for each item on the checklist now, then answer.';
const RECENT_ALERTS = 6;
const RECENT_ALERTS_MS = 3 * 24 * 60 * 60_000;

export function localDay(now: Date): string {
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function digestPulseReply(reply: string): string {
    // Preserve numbers, dates and durations: they may be the change the owner cares about.
    return createHash('sha256')
        .update(reply.toLowerCase().replace(/\s+/g, ' ').trim())
        .digest('hex');
}

function legacyDigest(reply: string): string {
    return digestPulseReply(
        reply
            .toLowerCase()
            .replace(/\d{4}-\d{2}-\d{2}/g, '')
            .replace(/\d{1,2}:\d{2}(:\d{2})?\s*(am|pm)?/g, '')
            .replace(/\d+(\.\d+)?\s*(ms|s|sec|seconds|m|min|minutes|h|hours)\b/g, '')
    );
}

export function isSilentPulseReply(reply: string): boolean {
    return reply.trim() === PULSE_SILENT_SENTINEL;
}

function safeError(error: unknown): string {
    return DLPService.scrub(error instanceof Error ? error.message : String(error));
}

function isBusy(error: unknown): boolean {
    return (
        error instanceof ExecutionBusyError ||
        (error instanceof Error && error.message === 'Supervisor is busy')
    );
}

function parseDecision(reply: string): PulseDecision {
    const decision = isSilentPulseReply(reply)
        ? ({ status: 'silent' } as const)
        : readModelJson(reply, PulseDecisionSchema);
    if (!decision) throw new Error('Background decision was not valid JSON');
    return decision;
}

function alertOf(decision: PulseDecision): Alert | undefined {
    if (decision.status === 'silent') return undefined;
    return 'headline' in decision ? buildAlert(decision) : alertFromText(decision.message);
}

/**
 * Pulse checks the owner's list with the same tools as a scheduled task. It can't message the owner:
 * it returns a decision, and only the host writes Inbox and sends alerts.
 */
export class PulseService {
    private timer: NodeJS.Timeout | null = null;
    private stopped = true;
    private running = false;
    private readonly workspace: WorkspaceStore;
    private readonly statePath: string;
    private state = PulseStateSchema.parse({});

    public constructor(
        private readonly supervisor: Supervisor,
        private readonly config: Config
    ) {
        this.workspace = new WorkspaceStore(config.homeDir);
        this.statePath = path.join(config.homeDir, 'data', 'pulse.json');
    }

    public async start(): Promise<void> {
        if (!this.config.pulse.enabled || !this.stopped) return;
        try {
            this.state = await this.loadState();
        } catch (error) {
            logger.warn(`Pulse is waiting for readable state: ${safeError(error)}`);
        }
        this.stopped = false;
        this.schedule();
    }

    public stop(): void {
        this.stopped = true;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }

    public async runOnce(now: Date = new Date()): Promise<PulseTickResult> {
        if (!this.config.pulse.enabled) return 'disabled';
        if (this.running) return 'skipped-busy';
        this.running = true;
        try {
            this.state = await this.loadState();
            return await this.wake(now);
        } catch (error) {
            logger.error(`Pulse could not persist or read its decision: ${safeError(error)}`);
            return 'error';
        } finally {
            this.running = false;
        }
    }

    private async wake(now: Date): Promise<PulseTickResult> {
        const today = localDay(now);
        if (this.state.day !== today) {
            Object.assign(this.state, {
                day: today,
                wakesToday: 0,
                errorStreak: 0,
                parkedReason: undefined
            });
            this.commit();
        }
        if (this.state.parkedReason) return 'skipped-parked';
        const directives = parseHeartbeatDirectives(
            await this.workspace.readFileOrEmpty('HEARTBEAT.md')
        );
        if (!directives.length) return 'skipped-empty';
        if (this.isQuietHour(now)) return 'skipped-quiet-hours';
        if (this.supervisor.isBusy()) return 'skipped-busy';
        if (this.state.wakesToday >= this.config.pulse.maxWakesPerDay) return 'skipped-budget';

        let decision: PulseDecision;
        const nextTick = this.state.tickCount + 1;
        let checked = false;
        try {
            const prompt = this.buildWakePrompt(directives, nextTick, now);
            const ask = (text: string) =>
                this.supervisor.executeTask(text, {
                    origin: 'pulse',
                    preemptible: true,
                    timeoutMs: WAKE_TIMEOUT_MS,
                    about: directives.join(' '),
                    onTool: (name) => (checked ||= name !== DISCOVERY)
                });
            let reply = await ask(prompt);
            // A weak model can write "checked, nothing due" and never look. That would mislead the
            // owner, and every later wake that reads the note.
            if (!checked) reply = await ask(`${prompt}\n${NOTHING_CHECKED}`);
            decision = parseDecision(reply);
            if (!checked) {
                logger.warn('Pulse did not check its list. Its answer is not used.');
                decision = { status: 'silent' };
            }
        } catch (error) {
            if (isBusy(error)) return 'skipped-busy';
            this.state.tickCount = nextTick;
            this.state.wakesToday++;
            this.state.errorStreak++;
            this.state.lastTickAt = now.toISOString();
            logger.warn(`Pulse wake failed: ${safeError(error).slice(0, 200)}`);
            if (this.state.errorStreak >= ERROR_PARK_THRESHOLD) {
                this.state.parkedReason = `${this.state.errorStreak} consecutive wake errors`;
                this.commit(
                    alertNotice(
                        `pulse:parked:${today}`,
                        buildAlert({
                            headline: 'Pulse is paused until tomorrow',
                            points: [`${this.state.parkedReason}.`]
                        }),
                        this.config,
                        now
                    )
                );
            } else {
                this.commit();
            }
            return 'error';
        }

        this.state.tickCount = nextTick;
        this.state.wakesToday++;
        this.state.errorStreak = 0;
        this.state.lastTickAt = now.toISOString();
        const alert = alertOf(decision);
        const message = alert && alertRecord(alert);
        const digest = message ? digestPulseReply(message) : undefined;
        const unchanged =
            !digest ||
            digest === this.state.lastNoticeDigest ||
            (!this.state.lastNoticeDigest &&
                Boolean(message && legacyDigest(message) === this.state.lastDigest));
        this.state.currentDelayMs = unchanged
            ? Math.min(this.currentDelayMs() * 2, this.ceilingMs())
            : this.floorMs();
        const note = decision.note ?? alert?.title;
        if (note)
            this.state.journal = [
                ...this.state.journal,
                {
                    at: now.toISOString(),
                    note: DLPService.scrub(note.replace(/\s+/g, ' ')).slice(0, JOURNAL_CHARS)
                }
            ].slice(-JOURNAL_ENTRIES);
        if (digest) this.state.lastNoticeDigest = digest;
        this.commit(
            !unchanged && alert
                ? alertNotice(`pulse:${today}:${digest}`, alert, this.config, now)
                : undefined
        );
        return !alert ? 'ran-silent' : unchanged ? 'ran-unchanged' : 'ran-changed';
    }

    private buildWakePrompt(directives: readonly string[], tick: number, now: Date): string {
        const sent = withAttentionStore(this.config.homeDir, (store) =>
            store.recentNotices('pulse:', new Date(now.getTime() - RECENT_ALERTS_MS), RECENT_ALERTS)
        );
        const dated = (entries: readonly { at: string; text: string }[]) =>
            entries.map(({ at, text }) => `- ${new Date(at).toLocaleString()}: ${text}`);
        return [
            `[Pulse wake #${tick} — autonomous, no owner present]`,
            'Owner checklist:',
            ...directives,
            ...(sent.length
                ? [
                      'Alerts you already sent the owner. Do not send the same news again:',
                      ...dated(sent.map(({ at, title }) => ({ at, text: title })).reverse())
                  ]
                : []),
            ...(this.state.journal.length
                ? [
                      'Your notes from earlier wakes:',
                      ...dated(this.state.journal.map(({ at, note }) => ({ at, text: note })))
                  ]
                : []),
            'Start with a tool call: check every item on the list against its current state. Do not assume that an earlier wake still holds, and do not repeat old work. Take what the owner said since then as true: if they say they dealt with something, do not ask whether they did. Take no purchase, trade, deployment, message or destructive action. Report only something concrete that needs the owner. Do not invent work.',
            'Finish with exactly one JSON object. Nothing to report: {"status":"silent","note":"…"}. Something new: {"status":"notify","headline":"…","points":["…"],"action":"…","note":"…"}. "note" is one short line for your next wake about what you checked and found. The host decides if anything is delivered.',
            ALERT_RULES
        ].join('\n');
    }

    private schedule(): void {
        if (this.stopped) return;
        this.timer = setTimeout(() => {
            void this.runOnce().finally(() => this.schedule());
        }, this.currentDelayMs());
        this.timer.unref?.();
    }

    private floorMs(): number {
        return this.config.pulse.floorSec * 1_000;
    }
    private ceilingMs(): number {
        return Math.max(this.floorMs(), this.config.pulse.ceilingSec * 1_000);
    }
    private currentDelayMs(): number {
        return Math.min(
            Math.max(this.state.currentDelayMs ?? this.floorMs(), this.floorMs()),
            this.ceilingMs()
        );
    }

    private isQuietHour(now: Date): boolean {
        const { activeHoursEnd: end, activeHoursStart: start } = this.config.pulse;
        if (start === end) return false;
        const hour = now.getHours();
        return !(start < end ? hour >= start && hour < end : hour >= start || hour < end);
    }

    private async loadState(): Promise<PulseState> {
        const current = withAttentionStore(this.config.homeDir, (store) => store.getState('pulse'));
        if (current !== undefined) return PulseStateSchema.parse(current);
        try {
            return PulseStateSchema.parse(JSON.parse(await fs.readFile(this.statePath, 'utf8')));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return PulseStateSchema.parse({});
        }
    }

    private commit(notice?: AttentionNotice): void {
        withAttentionStore(this.config.homeDir, (store) =>
            store.transaction(() => {
                store.setState('pulse', this.state);
                if (notice) store.addNotice(notice);
            })
        );
    }
}

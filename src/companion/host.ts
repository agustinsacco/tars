import { Worker } from '../workers/protocol.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolveMemoryMode } from '../memory/ledger-bridge.js';
import logger from '../utils/logger.js';
import { Diagnostics } from '../gateway/diagnostics.js';
import { RealtimeSessions } from '../realtime/session.js';
import { intelligence, intelligenceRequest, type Intelligence } from '../realtime/intelligence.js';
import { testPlanner, evaluation } from './live-planner.js';
import { liveReply } from './live-turn.js';
import { withoutAddressReply } from './live-facts.js';
import { join } from 'node:path';
import { z } from 'zod';
import {
    handleAttention,
    getAttentionQuietHours,
    setAttentionQuietHours
} from '../attention/attention-service.js';
import { type InboxItem } from '../attention/attention-store.js';
import { recordDreamEvidence } from '../attention/dream-evidence.js';
import { handleBrowser, stopBrowser } from '../browser/browser-handler.js';
import { listConnectorCalendar, listConnectorHealth } from '../connectors/index.js';
import {
    GatewayServer,
    GatewayError,
    type GatewayHandle,
    type GatewayRun
} from '../gateway/index.js';
import {
    closeMemoryLedgers,
    handleMemory,
    LedgerError,
    memoryErrorStatus,
    openMemoryLedger
} from '../memory/ledger.js';
import type { Harness } from '../harness/harness.js';
import { handleVoice, VOICE_INPUT_WAV_MAX_BYTES } from '../voice/voice-service.js';
import { DLPService } from '../utils/dlp-service.js';
import { handleSpeechStream, cancelSpeechStreams } from '../voice/stream.js';
import { VoiceStudio } from '../voice/studio.js';
import { handleVoiceManagement } from '../voice/management.js';
import { finishOAuthReturn, handleAccountManagement } from '../connectors/management.js';
import { traitCommand, reviewStyle } from './personality.js';
import { listener, personality, profile, updateProfile } from './preferences.js';

interface HostOptions {
    home: string;
    model: string;
    harness: Pick<Harness, 'submit' | 'record' | 'decide' | 'log' | 'working' | 'warm'>;
    listWorkers?: () => Promise<unknown>;
}
const owner = { principal: 'owner', label: 'companion' } as const;
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

async function calendar(home: string, signal: AbortSignal) {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 30);
    const window = { from: start.toISOString(), to: end.toISOString() };
    const providers = await listConnectorCalendar(home, window, signal);
    return { ...window, ...providers };
}

/** Live Intelligence lets the owner switch reads off. The harness refuses these on voice turns. */
const VOICE_READS: Record<Intelligence['tools'][number], readonly string[]> = {
    calendar: ['upcoming_calendar'],
    mail_headers: ['read_mail_headers', 'read_inbox_headers'],
    memory: ['memory', 'manage_facts', 'manage_notes'],
    workers: ['manage_workers'],
    skills: [],
    capabilities: []
};
function readsTurnedOff(home: string): string[] {
    const { automatic, tools } = intelligence(home);
    return Object.entries(VOICE_READS)
        .filter(([name]) => !automatic || !tools.some((tool) => tool === name))
        .flatMap(([, names]) => names);
}

/**
 * Adapts gateway turns to the harness. Typed turns are the owner's own words. Speech goes through
 * automatic recognition, so it may read but needs a tap on screen before it changes anything.
 */
export function companionTurn({
    home,
    harness,
    listWorkers
}: Pick<HostOptions, 'home' | 'harness' | 'listWorkers'>): GatewayRun {
    return async (text, signal, isPrivate, _effect, voice, live) => {
        signal.throwIfAborted();
        const submit = (authority: 'owner' | 'spoken') =>
            harness.submit(
                {
                    id: live?.turnId ?? randomUUID(),
                    text,
                    origin: voice ? 'voice' : 'app',
                    authority,
                    files: live?.attachments,
                    ...(voice && { disabledTools: readsTurnedOff(home) }),
                    ...(voice?.overlap && { interrupted: true }),
                    ...(isPrivate && {
                        private: true,
                        instruction:
                            'Private conversation. Answer directly. Do not claim to use tools or remember anything.'
                    })
                },
                { signal, sink: live, trace: live?.trace, onMetrics: live?.complete }
            );
        if (!voice?.live) return submit(voice ? 'spoken' : 'owner');

        live?.trace?.('direct');
        const style = traitCommand(text);
        let shared = false;
        let readMail = false;
        const reply = style
            ? reviewStyle(style)
            : await liveReply(
                  home,
                  text,
                  signal,
                  live && {
                      ...live,
                      tool: (name) => {
                          readMail ||= name === 'mail';
                          return live.tool?.(name) ?? (() => undefined);
                      }
                  },
                  listWorkers,
                  {
                      ask: () => {
                          shared = true;
                          return submit('spoken');
                      },
                      working: () => harness.working(),
                      stop: () => !!live && harness.log.cancelEarlier('voice', live.turnId)
                  }
              );
        // A fast answer never reached the main model. Tell it, so the next turn on any surface can
        // follow up. Mail and the saved address are not replayed into a later prompt.
        if (!shared && !signal.aborted)
            void harness.record({
                text,
                reply: readMail
                    ? 'I read the matching mail headers aloud. Their content is not kept here.'
                    : withoutAddressReply({ role: 'assistant', text: reply })
                      ? reply
                      : 'I read the saved address aloud. It is not kept here.',
                origin: 'voice'
            });
        return reply;
    };
}

export function companionRoutes(
    { home, model, listWorkers }: Omit<HostOptions, 'harness'>,
    services?: { diagnostics: Diagnostics; realtime: RealtimeSessions }
): GatewayHandle {
    const studio = new VoiceStudio(home);
    return async (method, path, body, context) => {
        const { signal } = context;
        signal.throwIfAborted();
        try {
            if (services && path === '/v2/diagnostics')
                return services.diagnostics.handle(context.deviceId, method, body);
            if (services && path === '/v2/realtime/intelligence') {
                if (!context.deviceId) throw new GatewayError(401, 'Unauthorized');
                return await intelligenceRequest(
                    home,
                    method,
                    body,
                    signal,
                    testPlanner(home),
                    evaluation
                );
            }
            if (services && path.startsWith('/v2/realtime/')) {
                return await services.realtime.handle(method, path, body, context);
            }
            if (path === '/v2/settings' && (method === 'GET' || method === 'PATCH')) {
                const settings =
                    method === 'PATCH' ? updateProfile(home, body, model) : profile(home);
                const quiet = getAttentionQuietHours(home);
                if (method === 'PATCH' && settings.quiet !== quiet.enabled)
                    setAttentionQuietHours(home, { ...quiet, enabled: settings.quiet });
                const providers = await listConnectorHealth(home);
                const connections = [
                    {
                        name: 'Voice service',
                        status: existsSync(join(home, 'voice', 'sidecar.sock'))
                            ? 'Installed'
                            : 'Not connected'
                    },
                    ...providers.map(({ name, status }) => ({ name, status }))
                ];
                return {
                    ...settings,
                    personality: personality(settings),
                    quiet: getAttentionQuietHours(home).enabled,
                    model,
                    models: [model],
                    zone: zone(),
                    connections
                };
            }
            if (path === '/v2/activity' && method === 'GET') {
                if (!listWorkers) return { available: false, workers: [] };
                try {
                    const records = z
                        .array(Worker)
                        .max(32)
                        .parse(await listWorkers());
                    return {
                        available: true,
                        workers: records
                            .filter((w) => w.state !== 'removed' && w.state !== 'registered')
                            .map(({ id, name, state, updatedAt }) => ({
                                id,
                                name: DLPService.scrub(name),
                                state,
                                updatedAt
                            }))
                            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
                    };
                } catch {
                    return { available: false, workers: [] };
                }
            }
            if (path === '/v2/studio/status' && method === 'GET') return await studio.status();
            if (/^\/v2\/studio\/(stream|next|cancel)$/.test(path))
                return await handleSpeechStream(
                    home,
                    method,
                    path,
                    body,
                    context,
                    studio.render.bind(studio)
                );
            if (path.startsWith('/v2/studio/') && method === 'POST')
                return await studio.command(path.slice('/v2/studio/'.length), body, signal);
            if (path.startsWith('/v2/speech/'))
                return await handleVoiceManagement(home, method, path, body);
            if (path.startsWith('/v2/accounts/'))
                return await handleAccountManagement(home, method, path, body, signal);
            if (path.startsWith('/v2/voice/'))
                return await handleVoice(
                    home,
                    method,
                    path,
                    body,
                    path === '/v2/voice/transcribe' ? profile(home).recognition : undefined
                );
            if (path === '/v2/browser') return await handleBrowser(home, method, path, body);
            if (/^\/v2\/memory(?:\/|$)/.test(path))
                return await handleMemory(home, method, path, body);
            if (path === '/v2/calendar' && method === 'GET') {
                const [local, remote] = await Promise.all([
                    handleAttention(home, method, path, body),
                    calendar(home, signal)
                ]);
                return { ...(local as object), ...remote };
            }
            if (path === '/v2/inbox' && method === 'GET') {
                const { items } = (await handleAttention(home, method, path, body)) as {
                    items: InboxItem[];
                };
                const proposals = openMemoryLedger(home)
                    .listCandidates()
                    .map((c) => ({
                        id: 'memory-' + c.id,
                        kind: 'approval',
                        title: 'Save to Memory?',
                        detail: [
                            c.scope,
                            c.currentValue ? `Previous: ${c.currentValue}` : '',
                            c.value,
                            c.reason
                        ]
                            .filter(Boolean)
                            .join('\n'),
                        at: c.createdAt,
                        state: 'pending'
                    }));
                return {
                    items: [
                        ...proposals,
                        ...items.map((item) => ({
                            ...item,
                            kind: item.actions.includes('approve') ? 'approval' : 'notice'
                        }))
                    ]
                };
            }
            const proposal = /^\/v2\/inbox\/memory-(cand_[a-f0-9-]{36})$/.exec(path);
            if (proposal && method === 'POST') {
                const { action } = z
                    .strictObject({ action: z.enum(['approve', 'decline']) })
                    .parse(body);
                const ledger = openMemoryLedger(home);
                if (action === 'approve') ledger.acceptCandidate(owner, proposal[1]);
                else ledger.declineCandidate(owner, proposal[1]);
                return { ok: true };
            }
            if (/^\/v2\/(calendar|inbox)(?:\/|$)/.test(path))
                return await handleAttention(home, method, path, body);
            return undefined;
        } catch (error) {
            if (
                error instanceof GatewayError &&
                (path.startsWith('/v2/studio/') ||
                    path.startsWith('/v2/realtime/') ||
                    path === '/v2/diagnostics')
            )
                throw error;
            if (error instanceof LedgerError)
                throw new GatewayError(memoryErrorStatus(error), error.message);
            if (error instanceof z.ZodError)
                throw new GatewayError(400, 'Check the submitted fields.');
            if (path === '/v2/accounts/gws')
                throw new GatewayError(
                    400,
                    'Could not link Google Workspace CLI. Check the dedicated host profile, primary address and selected reads. Refresh Accounts before retrying.'
                );
            if (path.startsWith('/v2/voice/'))
                throw new GatewayError(503, 'Voice unavailable. Try again or use text.');
            throw new GatewayError(400, 'Request not completed. Check the host and refresh.');
        }
    };
}

export async function startCompanion(options: HostOptions) {
    const { home } = options;
    const network = listener(home);
    if (!network?.enabled) return;
    if (resolveMemoryMode(home).kind !== 'ledger')
        throw new Error(
            'Stop Tars. Preview tars companion migrate, then run tars companion migrate --apply before starting the companion.'
        );
    const diagnostics = new Diagnostics(home, () =>
        logger.warn('Companion diagnostics could not be recorded.')
    );
    const realtime = new RealtimeSessions(
        home,
        (device) => (event, id, ms, seq) =>
            diagnostics.record(device, id, 'engine', event, { ms, seq }),
        () => options.harness.warm()
    );
    const gateway = new GatewayServer({
        home,
        diagnostics,
        port: network.port,
        allowedHosts: [new URL(network.origin).hostname],
        onDeviceRevoked: (id) => {
            realtime.stop(id);
            cancelSpeechStreams(home, id);
        },
        oauthReturn: { origin: network.origin, finish: (url) => finishOAuthReturn(home, url) },
        maxAudioBytes: VOICE_INPUT_WAV_MAX_BYTES,
        log: (message) => logger.info(DLPService.scrub(message).split(' failed:')[0]),
        run: companionTurn(options),
        turnLog: options.harness.log,
        onApproval: (id, decision) => options.harness.decide(id, decision, 'app'),
        handle: companionRoutes(options, { diagnostics, realtime }),
        stream: realtime,
        onCommitted: (id, text, reply) => {
            const at = new Date().toISOString();
            recordDreamEvidence(home, {
                id: `${id}:user`,
                principal: 'owner',
                source: 'companion',
                at,
                text
            });
            recordDreamEvidence(home, {
                id: `${id}:assistant`,
                principal: 'assistant',
                source: 'companion',
                at,
                text: reply
            });
        }
    });
    await gateway.start();
    void new VoiceStudio(home)
        .restore()
        .catch(() => logger.warn('Voice Studio could not resume. Check Voice & touch.'));
    return {
        async stop() {
            realtime.stop();
            cancelSpeechStreams(home);
            await gateway.stop();
            diagnostics.close();
            await stopBrowser(home).catch(() => undefined);
            closeMemoryLedgers();
        }
    };
}

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type Query, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Approvals } from './Approvals';
import type { LiveTurns } from './live';
import { VoiceStyleReview } from './Personality';
import { ApiError, mobile, type Turn, useConnection } from './api';
import { useAwake } from './awake';
import { idleAudio, RealtimeAudio, supportsDuplex } from './realtime';
import { Icon } from './ui';
import { ToolActivity } from './ToolActivity';
import type { AudioPrefs } from './voice';
import mark from './mark.webp';
import './RealtimeLab.css';

interface RealtimeStatus {
    stream?: number;
    available: boolean;
    reason?: string;
    language: 'auto' | 'en' | 'es';
    pauseMs: number;
}

interface Request {
    id: string;
    text: string;
    admission: 'sending' | 'checking' | 'rejected';
    cancel?: 'sending' | 'requested' | 'unknown';
}

function coreReceipt(request: Request, result: Turn | undefined, error: Error | null) {
    if (request.admission === 'sending') return 'Sending request…';
    if (request.admission === 'rejected') return 'Request rejected.';
    if (result?.state === 'done')
        return (
            <>
                <div className="eyebrow">TARS reply</div>
                <div className="realtime-text" dir="auto">
                    {result.text || 'Completed without a message.'}
                </div>
            </>
        );
    if (result?.state === 'cancelled') return 'Cancelled.';
    if (result?.state === 'failed') return 'Couldn’t complete this turn.';
    if (error) return 'Status unknown. Check history before sending again.';
    if (request.cancel === 'sending') return 'Requesting cancellation…';
    if (request.cancel === 'requested') return 'Cancellation requested. Waiting for host.';
    if (request.cancel === 'unknown') return 'Cancellation not confirmed.';
    if (result?.state === 'running') return result.activity || 'Running';
    if (result?.state === 'queued') return 'Queued';
    return 'Checking status…';
}

const usable = (view?: RealtimeStatus) => view?.stream === 2 && view.available === true;

export function useRealtimeStatus(personal: boolean, active = false) {
    const { api, online } = useConnection();
    const supported = personal && supportsDuplex();
    const [asking, setAsking] = useState(false);
    const [declined, setDeclined] = useState(false);
    const status = useQuery({
        queryKey: ['realtime/status'],
        queryFn: ({ signal }) =>
            api.request<RealtimeStatus>('realtime/status', 'GET', undefined, signal),
        enabled: online && supported && !active,
        retry: false,
        // One failed or early check must not leave voice switched off until the app reopens.
        refetchInterval: ({ state }) =>
            state.error || (state.data?.stream === 2 && !state.data.available) ? 5000 : false,
        gcTime: 0
    });
    const ready = online && supported && !status.error && usable(status.data);
    useEffect(() => {
        if (ready) setDeclined(false);
    }, [ready]);

    /** Asks the host again, for a tap that finds voice not ready. Says why when it still is not. */
    async function check() {
        let result: Pick<typeof status, 'data' | 'error'> | undefined;
        if (online && supported) {
            setAsking(true);
            try {
                // Joins a check that is already running.
                result = await status.refetch({ cancelRefetch: false });
            } finally {
                setAsking(false);
            }
            if (!result.error && usable(result.data)) return true;
        }
        setDeclined(true);
        if (online && personal) {
            const event = !supported
                ? 'voice_client'
                : result?.error
                  ? 'voice_check'
                  : result?.data?.reason === 'busy'
                    ? 'voice_busy'
                    : 'voice_engine';
            const count = result?.error instanceof ApiError ? result.error.status : undefined;
            void api
                .request('diagnostics', 'POST', { id: crypto.randomUUID(), event, count })
                .catch(() => {});
        }
        return false;
    }
    // Without data, each new attempt clears the last error. Keep showing it until something changes.
    const lastError = useRef<Error | null>(null);
    useEffect(() => {
        if (status.error || status.data) lastError.current = status.error;
    }, [status.error, status.data]);
    const problem = status.error ?? (status.data ? null : lastError.current);
    const failure = problem instanceof ApiError && problem.status;
    const reason = !personal
        ? 'Private conversation'
        : !online
          ? 'Offline'
          : !supported
            ? mobile
                ? 'This app is too old for voice'
                : 'Live needs a newer browser'
            : problem
              ? `Voice check failed${failure ? ` (${failure})` : ''}`
              : !status.data
                ? 'Checking Live'
                : status.data.reason === 'busy'
                  ? 'Live in use on another device'
                  : status.data.reason === 'unsupported'
                    ? 'Live unsupported on this host'
                    : status.data.stream === 1
                      ? 'Update your host for Live'
                      : 'Live is not running on your host';
    return {
        ready,
        // Later automatic checks stay in the background.
        checking:
            online &&
            supported &&
            (asking || (status.isPending && status.isFetching && !status.errorUpdateCount)),
        reason,
        declined: declined && !ready,
        /** An old phone app has no native audio. No host setting can fix that. */
        outdated: mobile && personal && !supported,
        check,
        setup: supported && status.data?.stream === 2,
        language:
            status.data?.language === 'en'
                ? 'English'
                : status.data?.language === 'es'
                  ? 'Spanish'
                  : 'Auto language',
        retry: supported && online ? check : undefined
    };
}

const terminal = (turn?: Turn) => !!turn && ['done', 'failed', 'cancelled'].includes(turn.state);

// Audio is foreground-only. Each admitted turn keeps its own receipt across tabs,
// including work superseded by a spoken correction. Only an explicit tap cancels it.
export function useRealtimeCore(personal: boolean) {
    const { api, online } = useConnection();
    const cache = useQueryClient();
    const [requests, setRequests] = useState<Request[]>([]);
    const turns = useQueries({
        queries: requests.map(({ id, admission }, index) => ({
            queryKey: ['realtime/turn', id],
            enabled: personal && online && admission === 'checking',
            gcTime: 0,
            staleTime: Infinity,
            retry: false,
            queryFn: async ({ signal }: { signal: AbortSignal }) => {
                const reply = await api.request<Turn>(`turns/${id}`, 'GET', undefined, signal);
                if (
                    reply.id !== id ||
                    !['queued', 'running', 'done', 'failed', 'cancelled'].includes(reply.state) ||
                    typeof reply.text !== 'string'
                )
                    throw Error('Invalid turn response');
                return reply;
            },
            refetchInterval: ({ state }: Query<Turn>) =>
                state.error || terminal(state.data)
                    ? false
                    : !index
                      ? state.dataUpdateCount < 60
                          ? 150
                          : 300
                      : 500
        }))
    });
    const receipts = requests.map((request, index) => {
        const turn = turns[index];
        const missing = turn.error instanceof ApiError && [404, 410].includes(turn.error.status);
        const pending = !missing && request.admission !== 'rejected' && !terminal(turn.data);
        return { request, turn, pending };
    });
    const finished = receipts
        .filter(({ turn }) => terminal(turn.data))
        .map(({ request }) => request.id)
        .join(',');
    useEffect(() => {
        if (finished && personal) void cache.invalidateQueries({ queryKey: ['history'] });
    }, [finished, personal, cache]);

    function patch(id: string, update: Partial<Request>) {
        setRequests((rows) => rows.map((row) => (row.id === id ? { ...row, ...update } : row)));
    }

    async function submit(source: RealtimeAudio, id: string, text: string, overlap: boolean) {
        if (!personal || !online) return;
        setRequests((rows) => [
            { id, text, admission: 'sending' },
            ...rows.filter(
                (row) =>
                    row.admission !== 'rejected' &&
                    !terminal(cache.getQueryData<Turn>(['realtime/turn', row.id]))
            )
        ]);
        try {
            const receipt = await api.request<Pick<Turn, 'id' | 'state'>>('turns', 'POST', {
                id,
                text,
                voice: {
                    transcript: text,
                    instructions: '',
                    live: true,
                    ...(overlap && { overlap: true })
                }
            });
            if (
                receipt.id !== id ||
                !['queued', 'running', 'done', 'failed', 'cancelled'].includes(receipt.state)
            )
                throw Error('Mismatched admission');
            source.report({ event: 'delegate', turnId: id });
            void cache.invalidateQueries({ queryKey: ['history'] });
        } catch (error) {
            source.stop(
                'Submission could not be confirmed. Check your conversation before trying again.'
            );
            if (
                error instanceof ApiError &&
                error.status >= 400 &&
                error.status < 500 &&
                error.status !== 408
            ) {
                patch(id, { admission: 'rejected' });
                return;
            }
            // Ambiguous admission: reconcile by ID. Never automatically send twice.
        }
        patch(id, { admission: 'checking' });
    }

    async function cancelCore(source: RealtimeAudio | null, id: string) {
        if (!personal || !online) return;
        source?.cancel(id);
        patch(id, { cancel: 'sending' });
        try {
            const reply = await api.request<Turn>(`turns/${id}/cancel`, 'POST', {});
            if (reply.id !== id) throw Error('Mismatched cancellation');
            patch(id, { cancel: 'requested' });
        } catch {
            source?.stop('Could not confirm cancellation.');
            patch(id, { cancel: 'unknown' });
        }
        void cache.invalidateQueries({ queryKey: ['realtime/turn', id] });
    }

    const pending = receipts.find((receipt) => receipt.pending);
    return {
        receipts,
        pending: !!pending,
        activity: pending?.turn.error
            ? 'Status unknown'
            : pending?.turn.data?.activity || pending?.turn.data?.state || 'Checking live request',
        uncertain: receipts.some(({ turn }) => !!turn.error),
        submit,
        cancelCore,
        clear: (id?: string) =>
            setRequests((rows) => (id ? rows.filter((row) => row.id !== id) : []))
    };
}

export type RealtimeCore = ReturnType<typeof useRealtimeCore>;

export function useRealtimeTalk(
    personal: boolean,
    blocked: boolean,
    core: RealtimeCore,
    prefs: AudioPrefs
) {
    const { api, online } = useConnection();
    const session = useRef<RealtimeAudio | null>(null);
    const [audio, setAudio] = useState(idleAudio);
    const [show, setShow] = useState(false);
    const active = audio.phase !== 'stopped';
    useAwake(active);
    const status = useRealtimeStatus(personal, active);
    const allowed = useRef(false);
    // A tap counts only until the owner leaves, opens something else or loses the connection.
    const tap = useRef(0);
    useLayoutEffect(() => {
        allowed.current = online && personal && !blocked && !core.uncertain;
        return () => {
            allowed.current = false;
            tap.current++;
        };
    }, [online, personal, blocked, core.uncertain]);

    useLayoutEffect(() => {
        const interrupt = () => {
            tap.current++;
            session.current?.stop('Session interrupted. Restart to use the microphone.');
        };
        const visibility = () => {
            if (document.hidden) interrupt();
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') session.current?.stop();
        };
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('offline', interrupt);
        window.addEventListener('pagehide', interrupt);
        window.addEventListener('tars:interrupt', interrupt);
        window.addEventListener('keydown', escape);
        return () => {
            document.removeEventListener('visibilitychange', visibility);
            window.removeEventListener('offline', interrupt);
            window.removeEventListener('pagehide', interrupt);
            window.removeEventListener('tars:interrupt', interrupt);
            window.removeEventListener('keydown', escape);
            session.current?.stop();
        };
    }, [api]);
    useLayoutEffect(() => {
        if (!online) session.current?.stop('Offline. Reconnect to start again.');
        if (core.uncertain) session.current?.stop('Unable to confirm turn status.');
        if (!personal || blocked) {
            session.current?.stop();
            setShow(false);
        }
    }, [online, personal, blocked, core.uncertain]);

    /** Only ever called from the owner's tap. */
    async function start() {
        const free = () => allowed.current && !session.current && !document.hidden;
        if (!free() || active) return;
        if (!status.ready) {
            const mine = ++tap.current;
            // The screen, network or conversation can change while the host answers.
            if (!(await status.check()) || mine !== tap.current || !free()) return;
        }
        setShow(true);
        const source = new RealtimeAudio(
            api,
            (state) => {
                if (session.current !== source) return;
                if (state.phase === 'stopped') session.current = null;
                setAudio(state);
            },
            prefs,
            core.submit
        );
        session.current = source;
        void source.start();
    }
    return { audio, session, active, start, status, core, show, setShow, barge: prefs.barge };
}

export function LiveConsent() {
    return (
        <p className="talkConsent" id="live-consent">
            Your mic streams to your host. Pauses send and save turns in your personal conversation.
            TARS can look things up by itself. Changes wait for your OK on screen. Replies play
            aloud.
        </p>
    );
}

export function RealtimeTalk({
    talk,
    live: { turns }
}: {
    talk: ReturnType<typeof useRealtimeTalk>;
    live: LiveTurns;
}) {
    const { online } = useConnection();
    const { audio, session, active, start, status, core, setShow, barge } = talk;
    const latest = core.receipts[0];
    const live = audio.phase === 'live';
    const [rating, setRating] = useState<number>();
    // More than one request can be open: the owner may keep talking while TARS works on one.
    useEffect(() => {
        if (!live || !online) return;
        for (const { request, turn } of core.receipts) {
            const { data } = turn;
            if (!data || data.id !== request.id) continue;
            const done = data.state === 'done';
            if (request.cancel || (terminal(data) && !done)) session.current?.cancel(data.id);
            else if (data.speech || done)
                session.current?.hear(
                    data.id,
                    data.speech ?? (data.text.trim() ? [{ text: data.text }] : []),
                    done
                );
        }
    }, [live, online, session, core.receipts]);
    const heading = !live
        ? 'Connecting…'
        : !audio.mic && !audio.playing
          ? 'Mic muted'
          : core.pending && !audio.playing && !audio.speaking
            ? core.activity
            : audio.playing
              ? 'Speaking'
              : audio.tail
                ? 'Resuming…'
                : audio.reading
                  ? 'Preparing reply'
                  : audio.speaking
                    ? 'Hearing you'
                    : 'Listening';
    return (
        <section aria-label="Live Talk" className="scroll stack realtime-talk">
            <div className="between realtime-bar">
                <div className="eyebrow flex" role="status">
                    <i className={audio.mic ? 'dot' : 'dot off'} />
                    {audio.mic ? 'Mic on' : 'Mic off'} ·{' '}
                    {live ? 'Live' : active ? 'Opening' : 'Stopped'}
                </div>
                {active && (
                    <button
                        className="chip"
                        onClick={() => {
                            session.current?.stop();
                            setShow(false);
                        }}
                    >
                        <Icon name="edit" /> Type
                    </button>
                )}
                {active ? (
                    <button
                        autoFocus
                        className="chip danger"
                        onClick={() => session.current?.stop()}
                    >
                        <Icon name="stop" /> Stop audio
                    </button>
                ) : (
                    <button className="chip" onClick={() => setShow(false)}>
                        <Icon name="back" /> Back to chat
                    </button>
                )}
            </div>
            {active && (
                <div className="card stack realtime-voice">
                    <div className="realtime-identity">
                        <div
                            className="signalMark"
                            aria-hidden="true"
                            data-phase={
                                !live
                                    ? 'opening'
                                    : audio.playing
                                      ? 'playing'
                                      : !audio.mic
                                        ? 'muted'
                                        : audio.speaking
                                          ? 'hearing'
                                          : audio.reading || core.pending
                                            ? 'thinking'
                                            : 'listening'
                            }
                        >
                            <img
                                src={mark}
                                alt=""
                                style={{
                                    transform: 'scale(' + (1 + (audio.level ?? 0) * 0.16) + ')'
                                }}
                            />
                        </div>
                        <div>
                            <div className="eyebrow">Personal · Changes need your OK</div>
                            <h2 aria-live="polite">
                                <span key={heading}>{heading}</span>
                            </h2>
                            <p className="sub">
                                {!live
                                    ? 'Starting audio…'
                                    : !audio.mic
                                      ? 'No microphone audio is sent'
                                      : audio.muted
                                        ? 'Replies muted · Mic stays on'
                                        : 'Saved to conversation'}
                            </p>
                        </div>
                    </div>
                    {live && (
                        <>
                            {audio.transcript ? (
                                <div className="realtime-caption" dir="auto">
                                    {audio.transcript}
                                </div>
                            ) : (
                                <p className="sub">
                                    {!audio.mic
                                        ? 'Unmute to continue speaking.'
                                        : audio.note ||
                                          (audio.playing
                                              ? barge
                                                  ? 'Just talk to interrupt.'
                                                  : 'Wait for the voice to stop before speaking.'
                                              : 'Pause to send. You can keep talking while TARS works.')}
                                </p>
                            )}
                            <div className="flex wrap">
                                <button
                                    className="chip grow"
                                    aria-pressed={!audio.mic}
                                    onClick={() => session.current?.toggleMicrophone()}
                                >
                                    <Icon name={audio.mic ? 'mute' : 'mic'} />
                                    {audio.mic ? 'Mute mic' : 'Unmute mic'}
                                </button>
                                <button
                                    className="chip grow"
                                    aria-pressed={audio.muted}
                                    onClick={() => session.current?.toggleMute()}
                                >
                                    {audio.muted ? 'Unmute replies' : 'Mute replies'}
                                </button>
                                {audio.reading && (
                                    <button
                                        className="chip grow"
                                        onClick={() => session.current?.stopReading()}
                                    >
                                        Interrupt
                                    </button>
                                )}
                            </div>
                            {audio.readError && (
                                <small role="alert">Could not read the reply aloud.</small>
                            )}
                        </>
                    )}
                </div>
            )}
            {audio.error && (
                <div className="notice" role="alert">
                    {audio.error}
                </div>
            )}
            <Approvals turns={turns} />
            {core.receipts.map(({ request, turn, pending }) => (
                <div
                    className="card stack realtime-core"
                    aria-label="Live turn"
                    role="region"
                    key={request.id}
                >
                    <div className="between">
                        <h3 className="flex">
                            <Icon name="talk" /> You
                        </h3>
                        {!pending && !audio.reading && (
                            <button className="chip" onClick={() => core.clear(request.id)}>
                                Dismiss receipt
                            </button>
                        )}
                    </div>
                    <div dir="auto" className="live-question">
                        {request.text}
                    </div>
                    {active &&
                        latest?.request.id === request.id &&
                        !request.cancel &&
                        turn.data?.state === 'done' && (
                            <VoiceStyleReview text={request.text} reply={turn.data.text} />
                        )}
                    <ToolActivity tools={turn.data?.tools} />
                    <div
                        role="status"
                        className={pending && !turn.error ? 'chatActivity flex' : undefined}
                    >
                        {pending && !turn.error && <span className="dot" />}
                        {coreReceipt(request, turn.data, turn.error)}
                    </div>
                    {pending && (
                        <>
                            <small>Stopping audio or leaving voice doesn’t cancel work.</small>
                            {turn.error && (
                                <button
                                    className="soft"
                                    disabled={!online}
                                    onClick={() => void turn.refetch()}
                                >
                                    Check turn status
                                </button>
                            )}
                            <button
                                className="soft"
                                disabled={
                                    !online ||
                                    request.admission === 'sending' ||
                                    request.cancel === 'sending' ||
                                    request.cancel === 'requested'
                                }
                                onClick={() => void core.cancelCore(session.current, request.id)}
                            >
                                Cancel work
                            </button>
                        </>
                    )}
                </div>
            ))}
            {!active && (
                <>
                    {status.ready && !core.uncertain ? (
                        <>
                            <LiveConsent />
                            <button
                                className="solid"
                                aria-describedby="live-consent"
                                onClick={() => {
                                    setRating(undefined);
                                    start();
                                }}
                            >
                                <Icon name="mic" /> Start live audio
                            </button>
                        </>
                    ) : (
                        <p className="sub">
                            {core.uncertain
                                ? 'Check turn status before starting again.'
                                : status.reason}
                        </p>
                    )}
                </>
            )}
            {live && audio.frames > 0 && (
                <details className="card realtime-diagnostics">
                    <summary>
                        Live diagnostics
                        {audio.roundTripMs !== undefined && ` · ${audio.roundTripMs} ms round trip`}
                    </summary>
                    <div className="stack">
                        <div className="realtime-metrics mono">
                            {audio.engineMs !== undefined && (
                                <span>Engine {audio.engineMs} ms</span>
                            )}
                            <span>
                                {audio.late}/{audio.frames} over 133 ms
                            </span>
                            {audio.jitterMs !== undefined && (
                                <span>Jitter {audio.jitterMs} ms</span>
                            )}
                            {audio.buffered !== undefined && <span>Buffered {audio.buffered}</span>}
                        </div>
                        <small>
                            Rate voice quality · 1 poor to 5 excellent. Diagnostics send timings,
                            counts and ratings, not audio or words.
                        </small>
                        <div className="flex" role="group" aria-label="Rate voice quality">
                            {([1, 2, 3, 4, 5] as const).map((value) => (
                                <button
                                    key={value}
                                    className="chip grow"
                                    aria-pressed={rating === value}
                                    onClick={() => {
                                        setRating(value);
                                        session.current?.report({
                                            event: 'quality',
                                            rating: value
                                        });
                                    }}
                                >
                                    {value}
                                </button>
                            ))}
                        </div>
                    </div>
                </details>
            )}
        </section>
    );
}

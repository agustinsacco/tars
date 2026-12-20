import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, type Turn, useConnection } from './api';
import { idleAudio, RealtimeAudio, supportsDuplex } from './realtime';
import { Icon } from './ui';
import type { AudioPrefs } from './voice';
import mark from './mark.webp';
import './RealtimeLab.css';

interface RealtimeStatus {
    stream?: number;
    available: boolean;
    reason?: string;
    profile: { style: string; reference: boolean };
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
                <div className="eyebrow">Verified Core response</div>
                <div className="realtime-text" dir="auto">
                    {result.text || 'Completed without a message.'}
                </div>
            </>
        );
    if (result?.state === 'cancelled') return 'Cancelled by Core.';
    if (result?.state === 'failed') return 'Core reported a failure.';
    if (error) return 'Status unknown. Check history before sending again.';
    if (request.cancel === 'sending') return 'Requesting cancellation…';
    if (request.cancel === 'requested') return 'Cancellation requested. Waiting for Core.';
    if (request.cancel === 'unknown') return 'Cancellation not confirmed.';
    if (result?.state === 'running') return result.activity || 'Running';
    if (result?.state === 'queued') return 'Queued';
    return 'Checking status…';
}

export function useRealtimeStatus(personal: boolean, active = false) {
    const { api, online } = useConnection();
    const supported = personal && supportsDuplex();
    const status = useQuery({
        queryKey: ['realtime/status'],
        queryFn: ({ signal }) =>
            api.request<RealtimeStatus>('realtime/status', 'GET', undefined, signal),
        enabled: online && supported && !active,
        retry: false,
        gcTime: 0
    });
    const ready =
        online &&
        supported &&
        !status.error &&
        status.data?.stream === 1 &&
        status.data.available === true;
    const reason = !personal
        ? 'Private conversation'
        : !online
          ? 'Offline'
          : !supported
            ? 'Realtime needs a newer app or browser'
            : status.isFetching
              ? 'Checking realtime'
              : status.data?.reason === 'busy'
                ? 'Realtime in use'
                : status.data?.reason === 'loading'
                  ? 'Realtime warming up'
                  : 'Realtime unavailable';
    return {
        ready,
        reason,
        profile: status.data?.profile,
        retry: supported && online && !status.isFetching ? status.refetch : undefined
    };
}

// Keep checking confirmed work across tab changes without keeping the microphone alive.
export function useRealtimeCore(personal: boolean) {
    const { api, online } = useConnection();
    const cache = useQueryClient();
    const [request, setRequest] = useState<Request>();
    // Core survives an audio stop. Only the host's matching terminal turn is a result.
    const turn = useQuery({
        queryKey: ['realtime/turn', request?.id],
        enabled: personal && online && request?.admission === 'checking',
        gcTime: 0,
        retry: false,
        queryFn: async ({ signal }) => {
            const reply = await api.request<Turn>(`turns/${request!.id}`, 'GET', undefined, signal);
            if (
                reply.id !== request!.id ||
                !['queued', 'running', 'done', 'failed', 'cancelled'].includes(reply.state) ||
                typeof reply.text !== 'string'
            )
                throw Error('Invalid Core response');
            return reply;
        },
        refetchInterval: ({ state }) =>
            !state.error && ['queued', 'running'].includes(state.data?.state ?? '') ? 500 : false
    });
    const result = turn.data;
    const terminal = result && ['done', 'failed', 'cancelled'].includes(result.state);
    const missing = turn.error instanceof ApiError && [404, 410].includes(turn.error.status);
    const pending = !!request && !missing && request.admission !== 'rejected' && !terminal;
    useEffect(() => {
        if (terminal) {
            for (const key of ['history', 'inbox', 'calendar', 'settings'])
                void cache.invalidateQueries({ queryKey: [key] });
        }
    }, [terminal, cache]);

    async function delegate(source: RealtimeAudio | null, text?: string, read = false) {
        if (!personal || !online || pending || !text || !source) return;
        const id = source.confirm(text, read);
        if (!id) return;
        setRequest({ id, text, admission: 'sending' });
        try {
            const receipt = await api.request<Pick<Turn, 'id' | 'state'>>('turns', 'POST', {
                id,
                text,
                voice: { transcript: text, instructions: '' }
            });
            if (receipt.id !== id) throw Error('Mismatched admission');
            source.report({ event: 'delegate', turnId: id });
        } catch (error) {
            source.stop('Core submission could not be confirmed.');
            if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
                setRequest({ id, text, admission: 'rejected' });
                return;
            }
            // Ambiguous admission: reconcile by ID. Never automatically send twice.
        }
        setRequest({ id, text, admission: 'checking' });
    }

    async function cancelCore(source: RealtimeAudio | null) {
        if (!personal || !request || !pending || !online) return;
        const { id } = request;
        setRequest({ ...request, cancel: 'sending' });
        try {
            const reply = await api.request<Turn>(`turns/${id}/cancel`, 'POST', {});
            if (reply.id !== id) throw Error('Mismatched cancellation');
            setRequest((current) =>
                current?.id === id ? { ...current, cancel: 'requested' } : current
            );
        } catch {
            source?.stop('Could not confirm cancellation.');
            setRequest((current) =>
                current?.id === id ? { ...current, cancel: 'unknown' } : current
            );
        }
        void cache.invalidateQueries({ queryKey: ['realtime/turn', id] });
    }

    return { request, pending, turn, delegate, cancelCore, clear: () => setRequest(undefined) };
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
    const status = useRealtimeStatus(personal, active);

    useLayoutEffect(() => {
        const interrupt = () =>
            session.current?.stop('Session interrupted. Restart to use the microphone.');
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
        if (core.turn.error) session.current?.stop('Unable to confirm Core status.');
        if (!personal || blocked) {
            session.current?.stop();
            setShow(false);
        }
    }, [online, personal, blocked, core.turn.error]);

    function start() {
        if (!status.ready || blocked || active || document.hidden || !navigator.onLine) return;
        setShow(true);
        session.current = new RealtimeAudio(api, setAudio, prefs);
        void session.current.start();
    }
    return { audio, session, active, start, status, core, show, setShow };
}

export function RealtimeTalk({
    talk,
    classic
}: {
    talk: ReturnType<typeof useRealtimeTalk>;
    classic: () => void;
}) {
    const { online } = useConnection();
    const { audio, session, active, start, status, core, setShow } = talk;
    const { request, turn, pending } = core;
    const result = turn.data;
    const live = audio.phase === 'live';
    const [rating, setRating] = useState<number>();
    const [read, setRead] = useState(false);
    useEffect(() => {
        if (!live || !audio.transcript) setRead(false);
    }, [live, audio.transcript]);
    useEffect(() => {
        if (live && result?.state === 'done' && !request?.cancel && request?.id === result.id)
            session.current?.deliver(result.id, result.text);
    }, [live, result, session, request]);
    return (
        <section aria-label="Realtime Talk" className="scroll stack realtime-talk">
            <div className="between realtime-bar">
                <div className="eyebrow flex" role="status">
                    <i className={audio.mic ? 'dot' : 'dot off'} />
                    {audio.mic ? 'Mic on' : 'Mic off'} ·{' '}
                    {live ? 'Live' : active ? 'Opening' : 'Stopped'}
                </div>
                {active ? (
                    <button className="chip danger" onClick={() => session.current?.stop()}>
                        <Icon name="stop" /> Stop audio
                    </button>
                ) : (
                    <button className="chip" onClick={() => setShow(false)}>
                        <Icon name="back" /> Back to Talk
                    </button>
                )}
            </div>
            {active && (
                <div className="card stack realtime-voice">
                    <div className="realtime-identity">
                        <img
                            src={mark}
                            alt=""
                            style={{ transform: 'scale(' + (1 + (audio.level ?? 0) * 0.16) + ')' }}
                        />
                        <div>
                            <div className="eyebrow">Realtime · Personal</div>
                            <h2>
                                Haru <span>· Unverified</span>
                            </h2>
                            <p className="sub">{status.profile?.style}</p>
                            {!!audio.renewals && (
                                <small>Live context refreshed · Core history kept</small>
                            )}
                        </div>
                    </div>
                    <div className="between">
                        <small>
                            Haru can’t act or verify results.{' '}
                            {audio.muted ? 'Your mic stays on.' : 'Headphones recommended.'}
                        </small>
                        {live && (
                            <button className="chip" onClick={() => session.current?.toggleMute()}>
                                {audio.muted ? 'Unmute Haru' : 'Mute Haru'}
                            </button>
                        )}
                    </div>
                    {audio.caption && (
                        <div className="realtime-caption" dir="auto">
                            {audio.caption}
                        </div>
                    )}
                </div>
            )}
            {audio.error && (
                <div className="notice" role="alert">
                    {audio.error}
                </div>
            )}
            {live && (
                <div className="card stack">
                    <div className="eyebrow">
                        {audio.transcript ? 'Your mic · Not sent to Core' : 'Mic transcription'}
                    </div>
                    {audio.transcript ? (
                        <>
                            <div className="realtime-text" dir="auto">
                                {audio.transcript}
                            </div>
                            <small>
                                Check every word. Confirming saves this in personal history and lets
                                Core act on it.
                            </small>
                            <label className="read-once">
                                <input
                                    type="checkbox"
                                    checked={read}
                                    onChange={(e) => setRead(e.target.checked)}
                                />
                                Read this reply aloud when ready
                            </label>
                            <div className="flex wrap">
                                <button
                                    className="solid grow"
                                    disabled={!online || pending || audio.reading}
                                    onClick={() =>
                                        void core.delegate(session.current, audio.transcript, read)
                                    }
                                >
                                    Confirm &amp; send to Core
                                </button>
                                <button className="soft" onClick={() => session.current?.dismiss()}>
                                    Discard
                                </button>
                            </div>
                        </>
                    ) : (
                        <p role="status">
                            {audio.reading
                                ? 'Core speaking · Realtime input paused'
                                : audio.note ||
                                  'Pause to review a request. Speech overlapping Haru is skipped.'}
                        </p>
                    )}
                </div>
            )}
            {request && (
                <div className="card stack realtime-core" aria-label="TARS Core" role="region">
                    <div className="between">
                        <h3 className="flex">
                            <Icon name="shield" /> TARS Core
                        </h3>
                        {!pending && !audio.reading && (
                            <button className="chip" onClick={core.clear}>
                                Dismiss receipt
                            </button>
                        )}
                    </div>
                    <small>
                        Your request: <bdi>{request.text}</bdi>
                    </small>
                    <div role="status">{coreReceipt(request, result, turn.error)}</div>
                    {live && result?.state === 'done' && result.text && (
                        <>
                            <button
                                className="soft"
                                onClick={() =>
                                    audio.reading
                                        ? session.current?.stopReading()
                                        : void session.current?.readAnswer(result.text)
                                }
                            >
                                {audio.reading ? 'Stop reading' : 'Read Core reply aloud'}
                            </button>
                            {audio.readError && (
                                <small role="alert">Could not read the reply aloud.</small>
                            )}
                        </>
                    )}
                    {pending && (
                        <>
                            <small>Stopping audio or leaving Talk doesn’t cancel Core work.</small>
                            {turn.error && (
                                <button
                                    className="soft"
                                    disabled={!online}
                                    onClick={() => void turn.refetch()}
                                >
                                    Check Core status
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
                                onClick={() => void core.cancelCore(session.current)}
                            >
                                Cancel Core work
                            </button>
                        </>
                    )}
                </div>
            )}
            {!active && (
                <>
                    {status.ready ? (
                        <>
                            <small>
                                Streams your mic to your host for live replies and transcription.
                                Personal only.
                            </small>
                            <button
                                className="solid"
                                onClick={() => {
                                    setRating(undefined);
                                    start();
                                }}
                            >
                                <Icon name="mic" /> Start live audio
                            </button>
                        </>
                    ) : (
                        <p className="sub">{status.reason}</p>
                    )}
                    <button
                        className="soft"
                        onClick={() => {
                            setShow(false);
                            classic();
                        }}
                    >
                        Switch to Classic
                    </button>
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
                            {audio.dropped !== undefined && <span>Dropped {audio.dropped}</span>}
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

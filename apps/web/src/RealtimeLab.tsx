import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, type Client, type Turn, useConnection } from './api';
import { idleAudio, RealtimeAudio } from './realtime';
import { Icon } from './ui';
import './RealtimeLab.css';

interface LabStatus {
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
    if (result?.state === 'running') return 'Running';
    if (result?.state === 'queued') return 'Queued';
    return 'Checking status…';
}

export function RealtimeLab({ api }: { api: Client }) {
    const { online } = useConnection();
    const cache = useQueryClient();
    const session = useRef<RealtimeAudio | null>(null);
    const [audio, setAudio] = useState(idleAudio);
    const [request, setRequest] = useState<Request>();
    const [rating, setRating] = useState<number>();
    const active = audio.phase !== 'stopped';
    const live = audio.phase === 'live';
    const status = useQuery({
        queryKey: ['realtime/status'],
        queryFn: ({ signal }) =>
            api.request<LabStatus>('realtime/status', 'GET', undefined, signal),
        enabled: online && !active,
        gcTime: 0
    });
    const ready = online && !status.error && status.data?.available === true;

    useLayoutEffect(() => {
        const interrupt = () =>
            session.current?.stop('Session interrupted. Restart to use the microphone.');
        const visibility = () => {
            if (document.hidden) interrupt();
        };
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('offline', interrupt);
        window.addEventListener('pagehide', interrupt);
        window.addEventListener('tars:interrupt', interrupt);
        return () => {
            document.removeEventListener('visibilitychange', visibility);
            window.removeEventListener('offline', interrupt);
            window.removeEventListener('pagehide', interrupt);
            window.removeEventListener('tars:interrupt', interrupt);
            session.current?.stop();
        };
    }, [api]);
    useLayoutEffect(() => {
        if (!online) session.current?.stop('Offline. Reconnect to start again.');
    }, [online]);

    function start() {
        if (!ready || active || document.hidden || !navigator.onLine) return;
        setRating(undefined);
        session.current = new RealtimeAudio(api, setAudio);
        void session.current.start();
    }

    // Core survives an audio stop. Only the host's matching terminal turn is a result.
    const turn = useQuery({
        queryKey: ['realtime/turn', request?.id],
        enabled: online && request?.admission === 'checking',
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
    const pending = !!request && request.admission !== 'rejected' && !terminal;
    useEffect(() => {
        if (turn.error) session.current?.stop('Unable to confirm Core status.');
        if (terminal) {
            for (const key of ['history', 'inbox', 'calendar', 'settings'])
                void cache.invalidateQueries({ queryKey: [key] });
        }
    }, [turn.error, terminal, cache]);

    async function delegate() {
        const text = audio.transcript;
        const source = session.current;
        if (!online || pending || !text || !source) return;
        const id = source.confirm(text);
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

    async function cancelCore() {
        if (!request || !pending || !online) return;
        const { id } = request;
        const source = session.current;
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

    return (
        <section aria-label="Realtime Lab" className="realtime-lab stack">
            <div className="between realtime-bar">
                <div className="eyebrow flex" role="status">
                    <i className={audio.mic ? 'dot' : 'dot off'} />
                    {audio.mic ? 'Mic on' : 'Mic off'} ·{' '}
                    {live ? 'Live' : active ? 'Opening' : 'Personal'}
                </div>
                {active && (
                    <button className="chip" onClick={() => session.current?.stop()}>
                        <Icon name="stop" /> Stop audio
                    </button>
                )}
            </div>
            <div className="card stack realtime-voice">
                <h3 className="flex">
                    <Icon name="wave" /> Haru · Unverified
                </h3>
                <p>Lab speech can be wrong. It can’t take actions or confirm results.</p>
                {live && (
                    <>
                        {audio.caption && (
                            <div className="realtime-caption" dir="auto">
                                {audio.caption}
                            </div>
                        )}
                        <button className="soft" onClick={() => session.current?.toggleMute()}>
                            {audio.muted ? 'Unmute Lab voice' : 'Mute Lab voice'}
                        </button>
                    </>
                )}
                {!active && (
                    <>
                        {audio.error && <div role="alert">{audio.error}</div>}
                        {ready ? (
                            <>
                                <small>
                                    {status.data?.profile?.reference
                                        ? 'Host voice reference'
                                        : 'No voice reference'}{' '}
                                    · Headphones recommended
                                </small>
                                <p>
                                    Starting streams your microphone to your host for live replies
                                    and transcription. Personal only. No attachments.
                                </p>
                                <button className="solid" onClick={start}>
                                    <Icon name="mic" /> Start live audio
                                </button>
                            </>
                        ) : status.isFetching ? (
                            <p>Checking host…</p>
                        ) : (
                            <>
                                <p>
                                    {!online
                                        ? 'Offline.'
                                        : status.data?.reason || 'Realtime is unavailable.'}{' '}
                                    Talk is unchanged.
                                </p>
                                <button
                                    className="soft"
                                    disabled={!online}
                                    onClick={() => void status.refetch()}
                                >
                                    Check again
                                </button>
                            </>
                        )}
                    </>
                )}
            </div>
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
                                Check every word. Confirming sends this to personal history and lets
                                Core act on it.
                            </small>
                            <div className="flex wrap">
                                <button
                                    className="solid grow"
                                    disabled={!online || pending}
                                    onClick={delegate}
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
                            {audio.note ||
                                'Pause after speaking to review a request. Speech overlapping Lab audio is skipped.'}
                        </p>
                    )}
                </div>
            )}
            {request && (
                <div className="card stack realtime-core" aria-label="TARS Core" role="region">
                    <h3 className="flex">
                        <Icon name="shield" /> TARS Core
                    </h3>
                    <small dir="auto">{request.text}</small>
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
                            {audio.reading && <small>Core speaking · Lab input paused</small>}
                            {audio.readError && (
                                <small role="alert">Could not read the reply aloud.</small>
                            )}
                        </>
                    )}
                    {pending && (
                        <>
                            <small>
                                Stopping audio or leaving the Lab doesn’t cancel Core work. Check
                                Talk for replies.
                            </small>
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
                                onClick={cancelCore}
                            >
                                Cancel Core work
                            </button>
                        </>
                    )}
                </div>
            )}
            {live && audio.frames > 0 && (
                <div className="stack realtime-diagnostics">
                    <div className="eyebrow">Live diagnostics</div>
                    <div className="between wrap mono">
                        <span>Engine {audio.engineMs} ms</span>
                        <span>Round trip {audio.roundTripMs} ms</span>
                        <span>
                            {audio.late}/{audio.frames} over 133 ms
                        </span>
                    </div>
                    <small>
                        Rate voice quality · 1 poor to 5 excellent. Diagnostics send timings, counts
                        and ratings, not audio or words.
                    </small>
                    <div className="flex" role="group" aria-label="Rate voice quality">
                        {([1, 2, 3, 4, 5] as const).map((value) => (
                            <button
                                key={value}
                                className="chip grow"
                                aria-pressed={rating === value}
                                onClick={() => {
                                    setRating(value);
                                    session.current?.report({ event: 'quality', rating: value });
                                }}
                            >
                                {value}
                            </button>
                        ))}
                    </div>
                </div>
            )}
        </section>
    );
}
